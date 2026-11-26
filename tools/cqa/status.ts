import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { appendLedger, FLEET } from './cost-ledger';

// Pipeline status table, computed from what is actually on disk — not from the
// orchestrating agent's memory. Run with no subcommand to print the current
// table; it is rebuilt from files every time, so it is correct after a context
// compaction, a restart, or a long stretch of subagent batches.
//
//   status.ts <repo>                         print the table (also writes status.md)
//   status.ts <repo> tasks                   print the task-list items (JSON) for the session's task tool
//   status.ts <repo> tokens <n> [--ws <workspace>] [--stage <stage>]
//                                           add n subagent tokens to the running budget total; with --ws/--stage
//                                           also record them in cost-ledger.json for the per-workspace cost report
//   status.ts <repo> cap <usd>               set the budget cap (default 100)
//   status.ts <repo> note <step> <text>      progress detail for a step with no per-batch output
//   status.ts <repo> done <step> [detail]    mark a step with no output file done (0, 1, 12)
//   status.ts <repo> skip <step> <reason>    mark a step skipped, with the reason
//
// Only `tokens/cap/note/done/skip` write state (.claude/cqa/status.json).

export const USD_PER_MTOK = 3.6; // same blended rate as run-cqa.md's Step 10
export const DEFAULT_CAP_USD = 100;

export type Mark = '⏳' | '🔄' | '✅' | '⏭️';
export interface Row {
  step: string;
  name: string;
  mark: Mark;
  detail: string;
}
export interface StatusState {
  tokens: number;
  capUsd: number;
  notes: Record<string, string>;
  done: Record<string, string>;
  skipped: Record<string, string>;
}

const readJSON = (p: string): any => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return undefined;
  }
};
const count = (dir: string, suffix: string): number =>
  existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(suffix)).length : 0;

export function emptyState(): StatusState {
  return { tokens: 0, capUsd: DEFAULT_CAP_USD, notes: {}, done: {}, skipped: {} };
}

interface Derived {
  done: boolean;
  detail: string; // result metric if done, progress if not
}

// What each step has produced so far, read straight from the output directory.
function derive(dir: string): Record<string, Derived> {
  const has = (f: string) => existsSync(join(dir, f));
  const manifest = readJSON(join(dir, 'manifest.json'));
  const units: number = manifest?.workUnits?.length ?? 0;

  const fileIn = readJSON(join(dir, 'file-review-input.json'));
  const fileBatchesDone = count(join(dir, 'files'), '.findings.json');
  const fileBatchesTotal: number = fileIn?.batches?.length ?? 0;
  let filesReviewed = 0;
  if (existsSync(join(dir, 'files'))) {
    for (const f of readdirSync(join(dir, 'files')).filter((n) => n.endsWith('.findings.json'))) {
      filesReviewed += readJSON(join(dir, 'files', f))?.reviewed?.length ?? 0;
    }
  }
  const fileDone = !!fileIn && fileBatchesTotal > 0 && fileBatchesDone >= fileBatchesTotal && filesReviewed >= (fileIn.fileCount ?? 0);

  const unitsDone = count(join(dir, 'units'), '.findings.json');
  const discoveryDone = has('discovery-findings.json') && units > 0 && unitsDone >= units;

  const djIn = readJSON(join(dir, 'discovery-judgment-input.json'));
  const recIn = readJSON(join(dir, 'reconciliation-input.json'));
  const refIn = readJSON(join(dir, 'refute-input.json'));
  const score = readJSON(join(dir, 'score.json'));

  const out: Record<string, Derived> = {
    '0': { done: !!manifest, detail: '' },
    '1': { done: !!manifest, detail: '' },
    '2': { done: !!manifest, detail: manifest ? `${units} work units, stack: ${manifest.stack}` : '' },
    '3': { done: has('version-brief.json'), detail: '' },
    '3.5': { done: has('project-docs-brief.json'), detail: '' },
    '3.7': {
      done: fileDone,
      detail: fileIn
        ? `${fileDone ? `${filesReviewed} files in ${fileBatchesTotal} batches` : `batch ${fileBatchesDone}/${fileBatchesTotal}, ${filesReviewed}/${fileIn.fileCount} files reviewed`}`
        : '',
    },
    '4': {
      done: discoveryDone,
      detail: discoveryDone ? `${unitsDone} units reviewed` : unitsDone > 0 ? `unit ${unitsDone}/${units}` : '',
    },
    '5': { done: has('findings.json'), detail: '' },
    '6': {
      done: has('discovery-findings.judged.json'),
      detail: djIn && !has('discovery-findings.judged.json') ? `${djIn.length} findings awaiting verdicts` : '',
    },
    '7': {
      done: has('reconciliation-findings.json'),
      detail: recIn?.targetGroups && !has('reconciliation-findings.json') ? `${recIn.targetGroups.length} target groups to review` : '',
    },
    '7.5': { done: has('storybook-coverage-findings.json'), detail: '' },
    '8': { done: has('holistic.json'), detail: '' },
    '9': {
      done: has('refute-result.json'),
      detail: refIn && !has('refute-result.json') ? 'refutation in progress' : '',
    },
    '10': { done: has('cost.json'), detail: '' },
    '11': { done: has('report.html'), detail: score?.overall?.grade ? `overall grade ${score.overall.grade}` : '' },
    '12': { done: false, detail: '' }, // no output file — marked with `done 12`
  };
  return out;
}

const NAMES: [string, string][] = [
  ['0', 'Bootstrap'],
  ['1', 'Preserve existing run'],
  ['2', 'Deterministic scan'],
  ['3', 'Version brief'],
  ['3.5', 'Project docs brief'],
  ['3.7', 'File review (per file)'],
  ['4', 'Discovery (per unit)'],
  ['5', 'Static judgment'],
  ['6', 'Discovery-judgment'],
  ['7', 'Reconciliation'],
  ['7.5', 'Storybook coverage'],
  ['8', 'Holistic synthesis'],
  ['9', 'Refutation'],
  ['10', 'Cost accounting'],
  ['11', 'Score + report'],
  ['12', 'Verify'],
];

export function buildRows(dir: string, state: StatusState = emptyState()): Row[] {
  const derived = derive(dir);
  const rows: Row[] = [];
  let currentAssigned = false;
  for (const [step, name] of NAMES) {
    const d = derived[step];
    let mark: Mark;
    let detail = d.detail;
    if (state.skipped[step] !== undefined) {
      mark = '⏭️';
      detail = state.skipped[step];
    } else if (d.done || state.done[step] !== undefined) {
      mark = '✅';
      detail = state.done[step] || d.detail;
    } else if (!currentAssigned || d.detail) {
      // The first unfinished step is the one being worked on; any other step
      // that already shows progress on disk is in progress too (don't hide it
      // behind an earlier step that was legitimately skipped or run out of order).
      mark = '🔄';
      currentAssigned = true;
      detail = [d.detail, state.notes[step]].filter(Boolean).join(' — ');
    } else {
      mark = '⏳';
      detail = '';
    }
    rows.push({ step, name, mark, detail });
  }
  return rows;
}

export function budgetLine(state: StatusState): string {
  const spent = (state.tokens * USD_PER_MTOK) / 1e6;
  const over = spent >= state.capUsd ? ' — CAP REACHED: stop dispatching subagent batches, finish the deterministic steps' : '';
  return `Budget: $${spent.toFixed(2)} / $${state.capUsd} spent so far (${state.tokens.toLocaleString('en-US')} subagent tokens @ $${USD_PER_MTOK}/MTok)${over}`;
}

export function renderTable(rows: Row[], state: StatusState): string {
  const lines = ['| Step | Status | Detail |', '|---|---|---|'];
  for (const r of rows) lines.push(`| ${r.step}. ${r.name} | ${r.mark} | ${r.detail} |`);
  return `${lines.join('\n')}\n\n${budgetLine(state)}\n`;
}

// The end user's task list (the checklist Claude Code / the desktop app pins
// under the conversation) has a small item cap, so the 16 pipeline steps are
// grouped into 11 items. Each item's text carries the live progress detail, so
// a long stage visibly advances instead of showing one frozen spinner.
const TASK_GROUPS: { name: string; steps: string[] }[] = [
  { name: 'Backup, driver scan', steps: ['0', '1', '2'] },
  { name: 'Version + project-docs briefs', steps: ['3', '3.5'] },
  { name: 'File review (every file)', steps: ['3.7'] },
  { name: 'Discovery (per unit)', steps: ['4'] },
  { name: 'Judgment passes', steps: ['5', '6'] },
  { name: 'Reconciliation (cross-unit)', steps: ['7'] },
  { name: 'Storybook coverage', steps: ['7.5'] },
  { name: 'Holistic synthesis', steps: ['8'] },
  { name: 'Refutation', steps: ['9'] },
  { name: 'Cost, score, report', steps: ['10', '11'] },
  { name: 'Verify + summary', steps: ['12'] },
];

export interface Task {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export function buildTasks(rows: Row[]): Task[] {
  const byStep = new Map(rows.map((r) => [r.step, r]));
  let current = false; // the task list wants exactly one in_progress item
  return TASK_GROUPS.map(({ name, steps }) => {
    const members = steps.map((s) => byStep.get(s)!);
    const finished = (r: Row) => r.mark === '✅' || r.mark === '⏭️';
    const active = members.filter((r) => r.mark === '🔄');
    let status: Task['status'];
    let detail = '';
    if (members.every(finished)) {
      status = 'completed';
      if (members.length === 1) detail = members[0].detail;
    } else if (active.length || members.some(finished)) {
      status = 'in_progress';
      detail = active.map((r) => r.detail).filter(Boolean).join('; ');
    } else {
      status = 'pending';
    }
    if (status === 'in_progress') {
      if (current) status = 'pending';
      else current = true;
    }
    return { content: detail ? `${name} — ${detail}` : name, status };
  });
}

export function loadState(dir: string): StatusState {
  return { ...emptyState(), ...(readJSON(join(dir, 'status.json')) ?? {}) };
}
export function saveState(dir: string, s: StatusState) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'status.json'), JSON.stringify(s, null, 2));
}
// Add subagent tokens to the running budget total (fleet.ts uses this when it
// attributes a task's tokens to its workspaces).
export function addTokens(dir: string, n: number): StatusState {
  const s = loadState(dir);
  s.tokens += n;
  saveState(dir, s);
  return s;
}

function main() {
  const [repoRoot = process.cwd(), cmd, a, ...rest] = process.argv.slice(2);
  const dir = join(repoRoot, '.claude', 'cqa');
  const state = loadState(dir);
  const known = new Set(NAMES.map(([s]) => s));
  const needStep = () => {
    if (!a || !known.has(a)) {
      console.error(`[cqa] unknown step "${a}" — expected one of ${[...known].join(', ')}`);
      process.exit(1);
    }
  };

  if (cmd === 'tokens') {
    const n = Number(a);
    if (!Number.isFinite(n) || n < 0) {
      console.error('[cqa] tokens expects a non-negative number');
      process.exit(1);
    }
    state.tokens += n;
    // Optional attribution for the per-workspace cost report:
    //   status.ts <repo> tokens <n> --ws <workspace> --stage <stage>
    const flagVal = (name: string) => {
      const i = rest.indexOf(name);
      return i >= 0 ? rest[i + 1] : undefined;
    };
    const stage = flagVal('--stage');
    const ws = flagVal('--ws');
    if (stage || ws) {
      appendLedger(repoRoot, [{ stage: stage ?? 'unspecified', workspace: ws ?? FLEET, tokens: n, at: new Date().toISOString() }]);
    }
  } else if (cmd === 'cap') {
    const n = Number(a);
    if (!Number.isFinite(n) || n <= 0) {
      console.error('[cqa] cap expects a positive dollar amount');
      process.exit(1);
    }
    state.capUsd = n;
  } else if (cmd === 'note') {
    needStep();
    state.notes[a] = rest.join(' ');
  } else if (cmd === 'done') {
    needStep();
    state.done[a] = rest.join(' ');
  } else if (cmd === 'skip') {
    needStep();
    state.skipped[a] = rest.join(' ') || 'skipped';
  } else if (cmd === 'tasks') {
    // Read-only: JSON for the session's task-list tool, same data as the table.
    console.log(JSON.stringify(buildTasks(buildRows(dir, state)), null, 2));
    return;
  } else if (cmd !== undefined) {
    console.error(`[cqa] unknown subcommand "${cmd}"`);
    process.exit(1);
  }
  if (cmd !== undefined) saveState(dir, state);

  const table = renderTable(buildRows(dir, state), state);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'status.md'), table);
  console.log(table);
}

if (require.main === module) {
  main();
}
