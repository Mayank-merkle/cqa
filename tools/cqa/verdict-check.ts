import { existsSync, readFileSync } from 'node:fs';
import type { Severity } from './types';

// Shared integrity checks for AI verdict files (verdicts.json,
// discovery-verdicts.json, refute-verdicts.json) before the apply-*.ts scripts
// merge them. Without these, a verdict whose id no longer matches any
// candidate was ignored and the candidate quietly fell through to
// NEEDS_CONTEXT — that is how four verdicts were lost in one run after the
// deterministic driver was re-run mid-pipeline (which regenerates candidate
// ids). The apply scripts now refuse to proceed on any mismatch unless the
// caller explicitly opts in with --allow-missing.

const VERDICTS = new Set(['CONFIRMED', 'FALSE_POSITIVE', 'NEEDS_CONTEXT']);
const REFUTE_RESULTS = new Set(['STANDS', 'REFUTED']);
const SEVERITIES: Severity[] = ['Low', 'Medium', 'High', 'Critical'];
const RANK: Record<string, number> = { Low: 0, Medium: 1, High: 2, Critical: 3 };

export interface ExpectedItem {
  id: string;
  severity?: Severity;
}

export interface VerdictProblems {
  stale: string[]; // expected ids no longer present in the candidate file
  missing: string[]; // expected ids with no verdict
  unknown: string[]; // verdict ids that match nothing expected
  duplicates: string[]; // ids with more than one verdict
  invalid: { id: string; problem: string }[];
  raised: string[]; // verdict severity higher than the candidate's (only when raising is disallowed)
}

export interface CheckOptions {
  kind?: 'judgment' | 'refute';
  allowRaise?: boolean; // static judgment may correct severity either way; discovery judgment may only lower it
}

// What the judge was actually shown: the *-input.json the prepare script
// wrote. When that file exists it — not the current candidates file — defines
// which ids need a verdict, and any id in it that is absent from the current
// candidates means the candidates were regenerated since (stale).
export function loadExpected(inputPath: string, candidates: ExpectedItem[]): { expected: ExpectedItem[]; stale: string[] } {
  if (!existsSync(inputPath)) return { expected: candidates, stale: [] };
  const input: ExpectedItem[] = JSON.parse(readFileSync(inputPath, 'utf8'));
  const have = new Set(candidates.map((c) => c.id));
  return { expected: input, stale: input.filter((i) => !have.has(i.id)).map((i) => i.id) };
}

export function checkVerdicts(expected: ExpectedItem[], verdicts: any[], stale: string[] = [], opts: CheckOptions = {}): VerdictProblems {
  const kind = opts.kind ?? 'judgment';
  const problems: VerdictProblems = { stale, missing: [], unknown: [], duplicates: [], invalid: [], raised: [] };
  const expectedById = new Map(expected.map((e) => [e.id, e]));
  const seen = new Set<string>();

  for (const v of Array.isArray(verdicts) ? verdicts : []) {
    const id = typeof v?.id === 'string' ? v.id : '';
    if (!id) {
      problems.invalid.push({ id: '(none)', problem: 'verdict has no string id' });
      continue;
    }
    if (seen.has(id)) problems.duplicates.push(id);
    seen.add(id);
    if (!expectedById.has(id)) problems.unknown.push(id);

    if (kind === 'refute') {
      if (!REFUTE_RESULTS.has(v.result)) problems.invalid.push({ id, problem: `result "${v.result}" is not STANDS or REFUTED` });
    } else {
      if (!VERDICTS.has(v.verdict)) problems.invalid.push({ id, problem: `verdict "${v.verdict}" is not CONFIRMED, FALSE_POSITIVE or NEEDS_CONTEXT` });
      if (v.severity !== undefined && !SEVERITIES.includes(v.severity)) problems.invalid.push({ id, problem: `severity "${v.severity}" is not a valid severity` });
      const exp = expectedById.get(id);
      if (!opts.allowRaise && exp?.severity && SEVERITIES.includes(v.severity) && RANK[v.severity] > RANK[exp.severity]) problems.raised.push(id);
    }
    if (typeof v.rationale !== 'string' || !v.rationale.trim()) problems.invalid.push({ id, problem: 'missing rationale' });
  }

  for (const e of expected) if (!seen.has(e.id)) problems.missing.push(e.id);
  return problems;
}

// Problems that make a merge untrustworthy. `missing` is blocking unless the
// caller passes allowMissing; `raised` is never blocking (it is clamped).
export function blockingProblems(p: VerdictProblems, allowMissing = false): string[] {
  const out: string[] = [];
  if (p.stale.length) {
    out.push(
      `${p.stale.length} id(s) the judge was given no longer exist in the candidate file, so the candidates were regenerated after the input was prepared (re-running the deterministic driver does this). Re-run the prepare script and re-judge: ${preview(p.stale)}`
    );
  }
  if (p.unknown.length) out.push(`${p.unknown.length} verdict id(s) match no candidate: ${preview(p.unknown)}`);
  if (p.duplicates.length) out.push(`${p.duplicates.length} id(s) have more than one verdict: ${preview(p.duplicates)}`);
  for (const i of p.invalid.slice(0, 5)) out.push(`invalid verdict ${i.id}: ${i.problem}`);
  if (p.invalid.length > 5) out.push(`...and ${p.invalid.length - 5} more invalid verdict(s)`);
  if (!allowMissing && p.missing.length) out.push(`${p.missing.length} candidate(s) have no verdict: ${preview(p.missing)}`);
  return out;
}

function preview(ids: string[]): string {
  return ids.slice(0, 5).join(', ') + (ids.length > 5 ? `, ... (+${ids.length - 5})` : '');
}

export function lowerSeverity(proposed: Severity | undefined, original: Severity): Severity {
  if (!proposed) return original;
  return RANK[proposed] > RANK[original] ? original : proposed;
}

// Used by the apply-*.ts main() functions: prints every problem and exits
// non-zero when the merge would be untrustworthy. `--allow-missing` demotes
// uncovered candidates to NEEDS_CONTEXT on purpose (and says so).
export function enforceVerdicts(label: string, problems: VerdictProblems, argv: string[]): void {
  const allowMissing = argv.includes('--allow-missing');
  const blocking = blockingProblems(problems, allowMissing);
  if (problems.raised.length) {
    console.warn(`[cqa] ${label}: ${problems.raised.length} verdict(s) raised severity above the candidate's; clamped back down: ${preview(problems.raised)}`);
  }
  if (allowMissing && problems.missing.length) {
    console.warn(`[cqa] ${label}: --allow-missing: ${problems.missing.length} candidate(s) without a verdict will be recorded as NEEDS_CONTEXT: ${preview(problems.missing)}`);
  }
  if (blocking.length) {
    console.error(`[cqa] ${label}: refusing to apply — verdicts do not line up with the candidates:`);
    for (const b of blocking) console.error(`  - ${b}`);
    console.error('  Nothing was written. Fix the verdict file (or pass --allow-missing to demote uncovered candidates on purpose).');
    process.exit(1);
  }
}
