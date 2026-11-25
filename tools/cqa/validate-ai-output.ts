import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

// Validates the files AI subagents write (per-file review, per-unit discovery,
// reconciliation) BEFORE merge-*.ts consumes them. Subagents are the least
// reliable link in the pipeline; in practice they have produced JSON that does
// not parse (a regex like /^[\w-]+$/ with unescaped backslashes), findings
// anchored to lines past the end of the file, and silently skipped files.
// Each of those used to surface late or not at all. This script catches them
// at the boundary, and with --fix repairs the two mechanically safe cases
// (invalid backslash escapes, and a line number that is wrong but whose
// snippet appears exactly once in the file).
//
//   npx tsx tools/cqa/validate-ai-output.ts <repo> [files|units|reconciliation|all] [--fix]
//
// Exit code 1 if any error remains; warnings never fail the run.

const SEVERITIES = new Set(['Critical', 'High', 'Medium', 'Low']);
const DIMENSIONS = new Set(['Security', 'Reliability', 'Correctness', 'Maintainability', 'Performance', 'TestCoverage', 'Accessibility']);
const ANCHOR_WINDOW = 3; // lines either side of the cited line the snippet may sit within
const SNIPPET_KEY_LEN = 35;

export interface Issue {
  level: 'error' | 'warning';
  where: string; // file (and finding index)
  message: string;
}

// JSON allows only \" \\ \/ \b \f \n \r \t \uXXXX. Models routinely write a
// regex or Windows path inside a string with a bare backslash (\w, \d, \.).
// Walking escape pairs left to right (not a naive "backslash not followed by
// X" lookahead) keeps a valid `\\` pair from being mistaken for an escape
// that precedes the next character.
export function repairInvalidEscapes(text: string): { text: string; repaired: number } {
  let repaired = 0;
  const out = text.replace(/\\(["\\/bfnrtu])?/g, (m, c) => {
    if (c) return m;
    repaired++;
    return '\\\\';
  });
  return { text: out, repaired };
}

export interface ParsedJson {
  value?: any;
  error?: string;
  repairedText?: string; // set when the file only parsed after repair
  repairs?: number;
}

export function parseAiJson(text: string): ParsedJson {
  try {
    return { value: JSON.parse(text) };
  } catch (first) {
    const { text: fixed, repaired } = repairInvalidEscapes(text);
    if (repaired > 0) {
      try {
        return { value: JSON.parse(fixed), repairedText: fixed, repairs: repaired };
      } catch {
        /* fall through to the original error, which is the more useful one */
      }
    }
    return { error: (first as Error).message };
  }
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

export function validateFindingShape(f: any): string[] {
  const problems: string[] = [];
  if (!f || typeof f !== 'object') return ['finding is not an object'];
  if (typeof f.file !== 'string' || !f.file) problems.push('missing file');
  else if (isAbsolute(f.file) || /^[a-zA-Z]:/.test(f.file) || f.file.includes('\\')) problems.push(`file "${f.file}" must be repo-relative with forward slashes`);
  if (!Number.isInteger(f.line) || f.line < 1) problems.push(`line "${f.line}" is not a positive integer`);
  if (typeof f.snippet !== 'string' || !f.snippet.trim()) problems.push('missing snippet');
  if (typeof f.category !== 'string' || !f.category.trim()) problems.push('missing category');
  if (typeof f.description !== 'string' || !f.description.trim()) problems.push('missing description');
  if (!SEVERITIES.has(f.severity)) problems.push(`severity "${f.severity}" is not Critical/High/Medium/Low`);
  return problems;
}

export interface AnchorResult {
  ok: boolean;
  problem?: string;
  suggestedLine?: number; // set when the snippet appears exactly once in the file
}

// An anchor is good when the file exists, the line is inside it, and the
// snippet appears on that line or within ANCHOR_WINDOW lines of it. When it is
// not, a unique match elsewhere in the file is offered as the likely true line.
export function checkAnchor(lines: string[] | null, line: number, snippet: string): AnchorResult {
  if (!lines) return { ok: false, problem: 'file does not exist' };
  const key = norm(snippet).slice(0, SNIPPET_KEY_LEN);
  const matches: number[] = [];
  if (key) lines.forEach((l, i) => { if (norm(l).includes(key)) matches.push(i + 1); });
  const suggestedLine = matches.length === 1 ? matches[0] : undefined;
  if (line > lines.length) return { ok: false, problem: `line ${line} is past the end of the file (${lines.length} lines)`, suggestedLine };
  if (!key) return { ok: true };
  const lo = Math.max(0, line - 1 - ANCHOR_WINDOW);
  const near = norm(lines.slice(lo, line + ANCHOR_WINDOW).join(' '));
  if (near.includes(key)) return { ok: true };
  return { ok: false, problem: `snippet not found within ${ANCHOR_WINDOW} lines of line ${line}`, suggestedLine };
}

class Repo {
  private cache = new Map<string, string[] | null>();
  constructor(readonly root: string) {}
  lines(file: string): string[] | null {
    if (!this.cache.has(file)) {
      try {
        this.cache.set(file, readFileSync(join(this.root, file), 'utf8').split(/\r?\n/));
      } catch {
        this.cache.set(file, null);
      }
    }
    return this.cache.get(file)!;
  }
}

interface Ctx {
  repo: Repo;
  fix: boolean;
  issues: Issue[];
  fixed: string[];
}

// Parses one AI output file (repairing escapes under --fix), checks every
// finding's shape and anchor (correcting a uniquely-resolvable line under
// --fix), writes the file back only if something was fixed, and returns the
// parsed object so the caller can check coverage.
function checkFile(ctx: Ctx, path: string, label: string): any | null {
  if (!existsSync(path)) {
    ctx.issues.push({ level: 'error', where: label, message: 'file is missing' });
    return null;
  }
  const raw = readFileSync(path, 'utf8');
  const parsed = parseAiJson(raw);
  let escapesRepaired = false;
  let linesChanged = false;
  if (parsed.error) {
    ctx.issues.push({ level: 'error', where: label, message: `invalid JSON: ${parsed.error}` });
    return null;
  }
  if (parsed.repairedText) {
    if (ctx.fix) {
      escapesRepaired = true;
      ctx.fixed.push(`${label}: escaped ${parsed.repairs} bare backslash(es) so the file parses`);
    } else {
      ctx.issues.push({ level: 'error', where: label, message: `invalid JSON (${parsed.repairs} bare backslash escape(s)); re-run with --fix to repair` });
    }
  }
  const value = parsed.value;

  const findings: any[] = Array.isArray(value?.findings) ? value.findings : [];
  if (!Array.isArray(value?.findings)) ctx.issues.push({ level: 'error', where: label, message: 'no "findings" array' });

  findings.forEach((f, i) => {
    const where = `${label} finding #${i + 1}${f?.category ? ` (${f.category})` : ''}`;
    const shape = validateFindingShape(f);
    for (const p of shape) ctx.issues.push({ level: 'error', where, message: p });
    if (f && f.dimension !== undefined && !DIMENSIONS.has(f.dimension)) {
      ctx.issues.push({ level: 'warning', where, message: `dimension "${f.dimension}" is not a scored dimension; merge will fall back to Reliability` });
    }
    if (f && f.severity === 'Critical') ctx.issues.push({ level: 'warning', where, message: 'severity Critical exceeds the pass cap of High' });
    if (shape.length) return;
    const res = checkAnchor(ctx.repo.lines(f.file), f.line, f.snippet);
    if (res.ok) return;
    if (ctx.fix && res.suggestedLine) {
      ctx.fixed.push(`${where}: line ${f.line} -> ${res.suggestedLine} (${f.file})`);
      f.line = res.suggestedLine;
      linesChanged = true;
    } else {
      const hint = res.suggestedLine ? ` — snippet appears once at line ${res.suggestedLine}; re-run with --fix to correct it` : '';
      ctx.issues.push({ level: 'error', where, message: `${f.file}:${f.line}: ${res.problem}${hint}` });
    }
  });

  // A line correction re-serializes the (already valid) parsed object; an
  // escape-only repair writes back the repaired text so the agent's own
  // formatting is left untouched.
  if (linesChanged) writeFileSync(path, JSON.stringify(value, null, 2));
  else if (escapesRepaired) writeFileSync(path, parsed.repairedText!);
  return value;
}

function stageFiles(ctx: Ctx, dir: string): void {
  const inputPath = join(dir, 'file-review-input.json');
  if (!existsSync(inputPath)) {
    ctx.issues.push({ level: 'error', where: 'files', message: 'file-review-input.json is missing (run prepare-file-review.ts first)' });
    return;
  }
  const input = JSON.parse(readFileSync(inputPath, 'utf8'));
  const reviewed = new Set<string>();
  for (const b of input.batches ?? []) {
    const label = `files/${b.batchId}.findings.json`;
    const v = checkFile(ctx, join(dir, 'files', `${b.batchId}.findings.json`), label);
    if (!v) continue;
    if (v.batchId !== b.batchId) ctx.issues.push({ level: 'error', where: label, message: `batchId "${v.batchId}" does not match "${b.batchId}"` });
    const got = new Set<string>(Array.isArray(v.reviewed) ? v.reviewed : []);
    got.forEach((f) => reviewed.add(f));
    const skipped = (b.files as string[]).filter((f) => !got.has(f));
    if (skipped.length) ctx.issues.push({ level: 'error', where: label, message: `${skipped.length} file(s) not listed in "reviewed" (silently skipped?): ${skipped.slice(0, 5).join(', ')}` });
    const extra = [...got].filter((f) => !(b.files as string[]).includes(f));
    if (extra.length) ctx.issues.push({ level: 'warning', where: label, message: `"reviewed" lists file(s) outside the batch: ${extra.slice(0, 5).join(', ')}` });
  }
}

function stageUnits(ctx: Ctx, dir: string): void {
  const manifestPath = join(dir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    ctx.issues.push({ level: 'error', where: 'units', message: 'manifest.json is missing' });
    return;
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  for (const u of manifest.workUnits ?? []) {
    const label = `units/${u.id}.findings.json`;
    const v = checkFile(ctx, join(dir, 'units', `${u.id}.findings.json`), label);
    if (!v) continue;
    if (v.unitId !== u.id) ctx.issues.push({ level: 'error', where: label, message: `unitId "${v.unitId}" does not match "${u.id}"` });
    if (typeof v.summary !== 'string' || !v.summary.trim()) ctx.issues.push({ level: 'error', where: label, message: 'missing summary (the holistic pass needs one even for a clean unit)' });
  }
}

function stageReconciliation(ctx: Ctx, dir: string): void {
  const path = join(dir, 'reconciliation.json');
  const v = checkFile(ctx, path, 'reconciliation.json');
  if (!v) return;
  const inputPath = join(dir, 'reconciliation-input.json');
  if (Array.isArray(v.groupsReviewed) && existsSync(inputPath)) {
    const input = JSON.parse(readFileSync(inputPath, 'utf8'));
    const done = new Set<string>(v.groupsReviewed);
    const missing = (input.targetGroups ?? []).map((g: any) => g.file).filter((f: string) => !done.has(f));
    if (missing.length) ctx.issues.push({ level: 'error', where: 'reconciliation.json', message: `${missing.length} target group(s) not reviewed: ${missing.slice(0, 5).join(', ')}` });
  } else if (!Array.isArray(v.groupsReviewed)) {
    ctx.issues.push({ level: 'warning', where: 'reconciliation.json', message: 'no "groupsReviewed" list, so exhaustiveness over targetGroups cannot be verified' });
  }
}

export function validateRepo(repoRoot: string, stages: string[], fix: boolean): { issues: Issue[]; fixed: string[] } {
  const dir = join(repoRoot, '.claude', 'cqa');
  const ctx: Ctx = { repo: new Repo(repoRoot), fix, issues: [], fixed: [] };
  const all = stages.includes('all');
  if (all || stages.includes('files')) stageFiles(ctx, dir);
  if (all || stages.includes('units')) stageUnits(ctx, dir);
  if (all || stages.includes('reconciliation')) stageReconciliation(ctx, dir);
  return { issues: ctx.issues, fixed: ctx.fixed };
}

function main() {
  const args = process.argv.slice(2);
  const fix = args.includes('--fix');
  const positional = args.filter((a) => !a.startsWith('--'));
  const repoRoot = positional[0] ?? process.cwd();
  const stages = positional.length > 1 ? positional.slice(1) : ['all'];

  const { issues, fixed } = validateRepo(repoRoot, stages, fix);
  for (const f of fixed) console.log(`[cqa] fixed: ${f}`);
  for (const i of issues) (i.level === 'error' ? console.error : console.warn)(`[cqa] ${i.level}: ${i.where}: ${i.message}`);
  const errors = issues.filter((i) => i.level === 'error').length;
  const warnings = issues.length - errors;
  console.log(`[cqa] validate-ai-output (${stages.join(', ')}): ${errors} error(s), ${warnings} warning(s)${fixed.length ? `, ${fixed.length} fix(es) applied` : ''}`);
  if (errors) {
    if (!fix) console.error('[cqa] re-run with --fix to repair invalid escapes and uniquely-resolvable line numbers; anything left needs a re-dispatch or a manual edit.');
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}
