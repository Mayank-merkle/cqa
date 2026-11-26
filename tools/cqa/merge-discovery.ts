import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Candidate, Severity } from './types';
import { coerceDimension } from './types';

// Aggregates the AI discovery output (code, deterministic). Reads the per-file
// results (.claude/cqa/files/*.findings.json, pass 0) and the per-unit results
// (.claude/cqa/units/*.findings.json, pass 1), normalizes the semantic findings
// into the common schema, and collects the unit summaries that feed the
// holistic pass.

const readJSON = (p: string): any => JSON.parse(readFileSync(p, 'utf8'));

function hash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

export function toCandidate(fd: any, collector: 'file-review' | 'discovery'): Candidate | null {
  if (!fd?.file || !fd?.line) return null; // no anchor, no finding
  const loc = `${fd.file}:${fd.line}`;
  const slug = String(fd.category ?? 'finding').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40);
  return {
    id: `semantic:${hash((fd.category ?? '') + loc)}`,
    ruleId: `semantic:${slug}`,
    category: fd.category ?? 'Semantic finding',
    dimension: coerceDimension(fd.dimension, 'Maintainability'),
    severity: (fd.severity ?? 'Medium') as Severity,
    source: 'semantic',
    collector,
    occurrences: 1,
    evidence: [{ file: fd.file, line: fd.line, snippet: String(fd.snippet ?? '').slice(0, 200) }],
    description: fd.description ?? '',
    suggestedFix: fd.suggestedFix ?? '',
  };
}

// The per-file pass runs first, so on a collision (same id, or two findings on
// the same file:line in the same dimension — the unit pass re-describing what
// the file pass already caught) the file-pass finding wins. Different
// dimensions on the same line are genuinely different findings and both stay.
export function dedupeFindings(fileFindings: Candidate[], unitFindings: Candidate[]): Candidate[] {
  const seen = new Set<string>();
  const out: Candidate[] = [];
  for (const c of [...fileFindings, ...unitFindings]) {
    const e = c.evidence[0];
    const locKey = `${e.file}:${e.line}:${c.dimension}`;
    if (seen.has(c.id) || seen.has(locKey)) continue;
    seen.add(c.id);
    seen.add(locKey);
    out.push(c);
  }
  return out;
}

function readDirFindings(dir: string): any[] {
  if (!existsSync(dir)) return [];
  const out: any[] = [];
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.findings.json'))) {
    try {
      out.push(readJSON(join(dir, f)));
    } catch {
      continue;
    }
  }
  return out;
}

// An adapter-less monorepo workspace gets only the per-file pass (Phase B of
// run-cqa.md), so it has files/*.findings.json and a `generic` manifest but no
// units/ directory. Its per-file findings are merged on their own so they can go
// through discovery-judgment like every other workspace's findings, instead of
// staying unjudged leads.
export function isFilesOnlyWorkspace(dir: string): boolean {
  if (existsSync(join(dir, 'units')) || !existsSync(join(dir, 'files'))) return false;
  try {
    return readJSON(join(dir, 'manifest.json'))?.stack === 'generic';
  } catch {
    return false;
  }
}

function main() {
  const repoRoot = process.argv[2] ?? process.cwd();
  const dir = join(repoRoot, '.claude', 'cqa');
  const unitsDir = join(dir, 'units');
  if (!existsSync(unitsDir) && !isFilesOnlyWorkspace(dir)) {
    console.error('[cqa] no .claude/cqa/units dir — run the discovery pass in Claude Code first');
    process.exit(1);
  }

  const unitData = readDirFindings(unitsDir);
  const fileData = readDirFindings(join(dir, 'files'));
  const summaries: Record<string, string> = {};
  for (const d of unitData) if (d?.unitId) summaries[d.unitId] = d.summary ?? '';

  const fileCands = fileData.flatMap((d) => (d?.findings ?? []).map((fd: any) => toCandidate(fd, 'file-review')).filter(Boolean) as Candidate[]);
  const unitCands = unitData.flatMap((d) => (d?.findings ?? []).map((fd: any) => toCandidate(fd, 'discovery')).filter(Boolean) as Candidate[]);
  const candidates = dedupeFindings(fileCands, unitCands);

  const rank: Record<Severity, number> = { Critical: 0, High: 1, Medium: 2, Low: 3 };
  candidates.sort((a, b) => rank[a.severity] - rank[b.severity]);

  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'discovery-findings.json'), JSON.stringify(candidates, null, 2));
  writeFileSync(join(dir, 'unit-summaries.json'), JSON.stringify(summaries, null, 2));
  const reviewed = fileData.reduce((n, d) => n + (d?.reviewed?.length ?? 0), 0);
  console.log(
    `[cqa] discovery: ${candidates.length} semantic findings (${fileCands.length} per-file, ${unitCands.length} per-unit, ${fileCands.length + unitCands.length - candidates.length} duplicates dropped); ${reviewed} files individually reviewed across ${fileData.length} batches, ${unitData.length} units`,
  );
  console.log('[cqa] note: discovery findings are AI-inferred (source: semantic). Eyeball before the report — same sign-off gate as everything else.');
}

if (require.main === module) {
  main();
}
