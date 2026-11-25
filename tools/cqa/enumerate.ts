import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { FileRecord, FileRole, Coverage } from './types';
import { classifyKind, hasPrivateKeyMaterial, looksBinary, skipStillApplies, universalExclusion } from './scope';

// Walk the repository and classify every file. Deterministic — this is where
// "scanning the whole codebase" actually happens (by the filesystem, which has
// no context limit).
//
// Scope: by default the whole repo is walked from its root, not just an
// adapter's srcDir, and every authored text file is reviewed — CSS, JSON,
// YAML, HTML, shell, CI workflows, docs — not only JS/TS. What is left out is
// decided by scope.ts (env and secret files, dependencies, build output,
// lockfiles, binaries, minified bundles, oversized data) plus the adapter's
// own skip list for things only it knows about (codegen, vendored libraries,
// nested workspaces). Every exclusion carries a reason that ends up in the
// manifest's coverage. Set `reviewAll: false` on an adapter to get the old
// JS/TS-under-srcDir behavior.

// Only the fields this module actually reads — narrower than the full
// AdapterConfig (which satisfies this structurally, so every existing caller
// is unaffected) so monorepo.ts can enumerate a workspace that matched no
// adapter at all using a minimal generic config, without needing to fabricate
// an eslintCmd/npmAuditCmd/etc. it has no use for.
export interface EnumerateConfig {
  srcDir: string;
  skip: { pattern: RegExp; reason: string }[];
  entryMatchers: RegExp[];
  notMeasured: string[];
  reviewAll?: boolean; // default true
}

const SAMPLE_BYTES = 64 * 1024;

function toRel(repoRoot: string, abs: string): string {
  return relative(repoRoot, abs).split(sep).join('/');
}

// The role a file plays by name (test, story, mock, ...). Under review-all
// these files are still scanned; the role only tells later passes what they
// are (e.g. tests are not entry points and are never reported as orphans).
function classifyRole(rel: string, cfg: EnumerateConfig): FileRole {
  if (/\.(test|spec)\./.test(rel) || /(^|\/)__tests__\//.test(rel)) return 'test';
  if (/\.stories\./.test(rel)) return 'story';
  if (/\.generated\./.test(rel)) return 'generated';
  if (/__mocks__|mockApi/.test(rel)) return 'mock';
  if (cfg.entryMatchers.some((m) => m.test('/' + rel))) return 'entry';
  return 'source';
}

// Legacy (source-only) classification, kept for reviewAll:false.
function classifyLegacy(rel: string, cfg: EnumerateConfig): { role: FileRole; skipReason?: string } {
  for (const s of cfg.skip) {
    if (s.pattern.test(rel)) {
      if (/\.(test|spec)\./.test(rel)) return { role: 'test', skipReason: s.reason };
      if (/\.stories\./.test(rel)) return { role: 'story', skipReason: s.reason };
      if (/\.generated\./.test(rel)) return { role: 'generated', skipReason: s.reason };
      if (/__mocks__|mockApi/.test(rel)) return { role: 'mock', skipReason: s.reason };
      return { role: 'config', skipReason: s.reason };
    }
  }
  if (cfg.entryMatchers.some((m) => m.test('/' + rel))) return { role: 'entry' };
  if (/\.(t|j)sx?$/.test(rel) || /\.mjs$/.test(rel)) return { role: 'source' };
  return { role: 'config', skipReason: 'non-source file' };
}

function readSample(abs: string): Buffer {
  let fd: number | undefined;
  try {
    fd = openSync(abs, 'r');
    const buf = Buffer.alloc(SAMPLE_BYTES);
    const n = readSync(fd, buf, 0, SAMPLE_BYTES, 0);
    return buf.subarray(0, n);
  } catch {
    return Buffer.alloc(0);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// Reason this file is excluded under review-all, or null if it is reviewed.
function exclusionReason(rel: string, abs: string, bytes: number, cfg: EnumerateConfig): string | null {
  const universal = universalExclusion(rel, bytes);
  if (universal) return universal;
  for (const s of cfg.skip) if (s.pattern.test(rel) && skipStillApplies(s.reason)) return s.reason;
  if (bytes === 0) return 'empty file';
  const sample = readSample(abs);
  if (looksBinary(sample)) return 'binary file';
  if (hasPrivateKeyMaterial(sample.toString('utf8'))) return 'contains private key material (never reviewed)';
  return null;
}

export function enumerate(repoRoot: string, cfg: EnumerateConfig): {
  files: FileRecord[];
  coverage: Coverage;
} {
  const reviewAll = cfg.reviewAll !== false;
  const root = reviewAll ? repoRoot : join(repoRoot, cfg.srcDir);
  const files: FileRecord[] = [];

  const walk = (dir: string) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const abs = join(dir, name);
      let st;
      try {
        st = statSync(abs);
      } catch {
        continue;
      }
      const rel = toRel(repoRoot, abs);
      if (st.isDirectory()) {
        if (reviewAll) {
          // Directories that are never authored source (dependencies, VCS,
          // build output, secret directories like .aws/.ssh) are pruned
          // wholesale and not counted, as node_modules always was.
          if (universalExclusion(rel + '/', 0)) continue;
          if (cfg.skip.some((s) => s.pattern.test(rel + '/') && skipStillApplies(s.reason))) continue;
        } else if (cfg.skip.some((s) => s.pattern.test(rel + '/'))) {
          continue;
        }
        walk(abs);
        continue;
      }

      if (!reviewAll) {
        const { role, skipReason } = classifyLegacy(rel, cfg);
        const scanned = role === 'source' || role === 'entry';
        files.push({ path: rel, role, bytes: st.size, scanned, skipReason });
        continue;
      }

      const reason = exclusionReason(rel, abs, st.size, cfg);
      const role = classifyRole(rel, cfg);
      if (reason) {
        // An excluded file is never an entry point, whatever its name matches.
        files.push({ path: rel, role: role === 'entry' ? 'source' : role, bytes: st.size, scanned: false, skipReason: reason, kind: classifyKind(rel) });
      } else {
        files.push({ path: rel, role, bytes: st.size, scanned: true, kind: classifyKind(rel) });
      }
    }
  };
  walk(root);

  const reviewed = files.filter((f) => f.scanned);
  const excluded = files.filter((f) => !f.scanned);
  const excludedByReason: Record<string, number> = {};
  for (const f of excluded) {
    const r = f.skipReason ?? 'other';
    excludedByReason[r] = (excludedByReason[r] ?? 0) + 1;
  }
  const reviewedByKind: Record<string, number> = {};
  for (const f of reviewed) {
    const k = f.kind ?? 'code';
    reviewedByKind[k] = (reviewedByKind[k] ?? 0) + 1;
  }

  const coverage: Coverage = {
    totalFiles: files.length,
    sourceFiles: reviewed.length,
    reviewedByKind,
    excludedFiles: excluded.length,
    excludedByReason,
    reviewedPct: files.length ? Math.round((reviewed.length / files.length) * 100) : 0,
    notMeasured: [...cfg.notMeasured],
  };

  return { files, coverage };
}
