import { execSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEPTH_STAGES, depthSummary, planDepth, readDepth, writeDepth, type DepthPlan } from './depth';
import { alreadyRecorded, appendLedger, attribute, buildCostJson, readLedger, rollup, stageBreakdown, type LedgerEntry } from './cost-ledger';
import { parseAiJson } from './validate-ai-output';
import { addTokens, loadState } from './status';

// Fleet orchestration for monorepo mode. Phase B of run-cqa.md used to be a
// loose recipe the orchestrating agent improvised: split each AI stage's input
// into batches, pack small workspaces together so one subagent is not spent on
// three findings, remember which batches had been dispatched, merge the results
// back per workspace, and attribute the spend. Improvised, that lost a batch
// (never dispatched, noticed only at merge) and produced no per-workspace cost.
// This tool makes the plan an artifact on disk, so "what is missing" is a
// question the filesystem answers.
//
//   fleet.ts <root> depth                          decide + write depth.json for every matched workspace
//   fleet.ts <root> plan <stage> [--max-chunk N] [--max-task N] [--reset] [--only id,id]
//   fleet.ts <root> prompt <stage> <taskId>        the standard prompt for one subagent task
//   fleet.ts <root> status <stage>                 which tasks have all their outputs
//   fleet.ts <root> merge <stage> [--apply]        per workspace: validate, merge, optionally apply
//   fleet.ts <root> tokens <stage> <taskId> <n> [--force]   attribute a task's tokens to its workspaces
//   fleet.ts <root> cost                           write each workspace's cost.json and the fleet's
//   fleet.ts <root> briefs                         give every matched workspace a version/docs brief
//
// stages: judgment, discovery-judgment, reconciliation, refute, holistic

export type FleetStage = 'judgment' | 'discovery-judgment' | 'reconciliation' | 'refute' | 'holistic';

interface StageDef {
  label: string;
  prepare: string; // script that writes inputFile for one workspace
  inputFile: string;
  outputFile: string; // the canonical per-workspace file the merged output becomes
  apply?: string; // script that consumes outputFile
  doc: string; // playbook the subagent follows
  kind: 'array' | 'groups' | 'single';
  tier: 'all' | 'full'; // which workspaces run it (see depth.ts)
  genericOk: boolean; // adapter-less workspaces take part (their per-file findings)
  stageId: string; // depth.ts stage this corresponds to
}

export const STAGES: Record<FleetStage, StageDef> = {
  judgment: {
    label: 'static-judgment',
    prepare: 'prepare-judgment.ts',
    inputFile: 'judgment-input.json',
    outputFile: 'verdicts.json',
    apply: 'apply-verdicts.ts',
    doc: 'JUDGMENT.md',
    kind: 'array',
    tier: 'all',
    genericOk: false,
    stageId: 'judgment',
  },
  'discovery-judgment': {
    label: 'discovery-judgment',
    prepare: 'prepare-discovery-judgment.ts',
    inputFile: 'discovery-judgment-input.json',
    outputFile: 'discovery-verdicts.json',
    apply: 'apply-discovery-verdicts.ts',
    doc: 'DISCOVERY_JUDGMENT.md',
    kind: 'array',
    tier: 'all',
    genericOk: true,
    stageId: 'discovery-judgment',
  },
  reconciliation: {
    label: 'reconciliation',
    prepare: 'prepare-reconciliation.ts',
    inputFile: 'reconciliation-input.json',
    outputFile: 'reconciliation.json',
    apply: 'merge-reconciliation.ts',
    doc: 'RECONCILIATION.md',
    kind: 'groups',
    tier: 'full',
    genericOk: false,
    stageId: 'reconciliation',
  },
  refute: {
    label: 'refutation',
    prepare: 'prepare-refute.ts',
    inputFile: 'refute-input.json',
    outputFile: 'refute-verdicts.json',
    apply: 'apply-refute.ts',
    doc: 'REFUTE.md',
    kind: 'array',
    tier: 'full',
    genericOk: false,
    stageId: 'refutation',
  },
  holistic: {
    label: 'holistic-synthesis',
    prepare: 'prepare-holistic.ts',
    inputFile: 'holistic-input.json',
    outputFile: 'holistic.json',
    doc: 'HOLISTIC.md',
    kind: 'single',
    tier: 'full',
    genericOk: false,
    stageId: 'holistic',
  },
};

export const DEFAULT_MAX_CHUNK = 40; // items per verdict/finding file a subagent writes
export const DEFAULT_MAX_TASK = 45; // items per subagent dispatch (several small chunks can share one)
const SINGLE_WEIGHT = 15; // a holistic pass is one input file; pack ~3 per dispatch

export interface FleetWorkspace {
  id: string;
  dir: string;
  cqa: string;
  adapterId: string | null;
  workUnits: number;
}

export function listWorkspaces(root: string): FleetWorkspace[] {
  const p = join(root, '.claude', 'cqa', 'system-manifest.json');
  if (!existsSync(p)) throw new Error('system-manifest.json not found — run monorepo.ts (Phase A) first');
  const m = JSON.parse(readFileSync(p, 'utf8'));
  // Absolute paths: the task files and prompts are read by subagents whose working directory is not this process's.
  const abs = resolve(root);
  return (m.workspaces ?? []).map((w: any) => {
    const dir = join(abs, w.workspace);
    return { id: w.workspace, dir, cqa: join(dir, '.claude', 'cqa'), adapterId: w.adapterId ?? null, workUnits: w.workUnits ?? 0 };
  });
}

export function depthFor(w: FleetWorkspace): DepthPlan {
  return readDepth(w.cqa) ?? planDepth(w.workUnits);
}

export function selectWorkspaces(stage: FleetStage, all: FleetWorkspace[]): { selected: FleetWorkspace[]; skipped: { workspace: string; reason: string }[] } {
  const def = STAGES[stage];
  const selected: FleetWorkspace[] = [];
  const skipped: { workspace: string; reason: string }[] = [];
  for (const w of all) {
    if (!w.adapterId) {
      if (def.genericOk) selected.push(w);
      else skipped.push({ workspace: w.id, reason: 'no adapter: only per-file review (and its judgment) applies' });
      continue;
    }
    const d = depthFor(w);
    if (def.tier === 'full' && !d.stages[def.stageId as keyof DepthPlan['stages']]?.run) {
      skipped.push({ workspace: w.id, reason: d.stages[def.stageId as keyof DepthPlan['stages']]?.reason ?? 'light tier' });
      continue;
    }
    selected.push(w);
  }
  return { selected, skipped };
}

// Split n items into near-equal chunks of at most `max`.
export function chunkSizes(n: number, max: number): number[] {
  if (n <= 0) return [];
  const chunks = Math.ceil(n / max);
  const base = Math.floor(n / chunks);
  const extra = n % chunks;
  return Array.from({ length: chunks }, (_, i) => base + (i < extra ? 1 : 0));
}

export interface Part {
  workspace: string;
  chunkId: string;
  count: number;
  inputPath: string;
  outputPath: string;
}
export interface Task {
  taskId: string;
  items: number;
  parts: Part[];
}

// First-fit decreasing: fill each dispatch with as many chunks as fit.
export function packParts(parts: Part[], maxTask: number, prefix: string): Task[] {
  const tasks: Task[] = [];
  for (const p of [...parts].sort((a, b) => b.count - a.count)) {
    let t = tasks.find((x) => x.items + p.count <= maxTask);
    if (!t) {
      t = { taskId: '', items: 0, parts: [] };
      tasks.push(t);
    }
    t.parts.push(p);
    t.items += p.count;
  }
  tasks.forEach((t, i) => (t.taskId = `${prefix}-${String(i + 1).padStart(2, '0')}`));
  return tasks;
}

export interface TaskFile {
  stage: FleetStage;
  generatedAt: string;
  maxChunk: number;
  maxTask: number;
  tasks: Task[];
  empty: string[]; // workspaces whose prepared input held nothing to review
  skipped: { workspace: string; reason: string }[];
  errors: { workspace: string; error: string }[];
}

const fleetDir = (root: string) => join(root, '.claude', 'cqa', 'fleet');
export const tasksPath = (root: string, stage: FleetStage) => join(fleetDir(root), `${stage}.tasks.json`);
const stageDirOf = (w: FleetWorkspace, stage: FleetStage) => join(w.cqa, 'fleet', stage);

const readJSON = (p: string): any => JSON.parse(readFileSync(p, 'utf8'));

function pluginDir(): string {
  return __dirname;
}

export function runScript(script: string, workspaceDir: string): string {
  return execSync(`npx tsx "${join(pluginDir(), script)}" "${workspaceDir}"`, { cwd: resolve(pluginDir(), '..', '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

export interface PlanOptions {
  maxChunk?: number;
  maxTask?: number;
  reset?: boolean;
  only?: string[]; // restrict the plan to these workspace ids (e.g. just the adapter-less ones)
  prepare?: (script: string, workspaceDir: string) => void; // injectable for tests
}

export function planStage(root: string, stage: FleetStage, opts: PlanOptions = {}): TaskFile {
  const def = STAGES[stage];
  const maxChunk = opts.maxChunk ?? DEFAULT_MAX_CHUNK;
  const maxTask = opts.maxTask ?? DEFAULT_MAX_TASK;
  const prepare = opts.prepare ?? ((s: string, d: string) => void runScript(s, d));
  const picked = selectWorkspaces(stage, listWorkspaces(root));
  const only = opts.only?.length ? new Set(opts.only) : undefined;
  if (only) {
    const known = new Set(listWorkspaces(root).map((w) => w.id));
    const unknown = [...only].filter((id) => !known.has(id));
    if (unknown.length) throw new Error(`--only names no such workspace: ${unknown.join(', ')}`);
  }
  const selected = only ? picked.selected.filter((w) => only.has(w.id)) : picked.selected;
  const skipped = only ? picked.skipped.filter((x) => only.has(x.workspace)) : picked.skipped;

  const parts: Part[] = [];
  const empty: string[] = [];
  const errors: { workspace: string; error: string }[] = [];

  for (const w of selected) {
    const dir = stageDirOf(w, stage);
    if (existsSync(dir) && !opts.reset) {
      const hasOut = readdirSync(dir).some((f) => f.endsWith('.output.json'));
      if (hasOut) {
        errors.push({ workspace: w.id, error: `agent outputs already exist in ${dir}; pass --reset to discard them and re-plan` });
        continue;
      }
    }
    try {
      if (!w.adapterId && !existsSync(join(w.cqa, 'discovery-findings.json'))) prepare('merge-discovery.ts', w.dir);
      prepare(def.prepare, w.dir);
      const input = readJSON(join(w.cqa, def.inputFile));
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });

      if (def.kind === 'single') {
        parts.push({ workspace: w.id, chunkId: 'c01', count: SINGLE_WEIGHT, inputPath: join(w.cqa, def.inputFile), outputPath: join(w.cqa, def.outputFile) });
        continue;
      }
      const items: any[] = def.kind === 'groups' ? input.targetGroups ?? [] : Array.isArray(input) ? input : [];
      if (!items.length) {
        empty.push(w.id);
        continue;
      }
      let at = 0;
      chunkSizes(items.length, maxChunk).forEach((size, i) => {
        const chunkId = `c${String(i + 1).padStart(2, '0')}`;
        const slice = items.slice(at, at + size);
        at += size;
        const inputPath = join(dir, `${chunkId}.input.json`);
        writeFileSync(inputPath, JSON.stringify(def.kind === 'groups' ? { ...input, targetGroups: slice } : slice));
        parts.push({ workspace: w.id, chunkId, count: size, inputPath, outputPath: join(dir, `${chunkId}.output.json`) });
      });
    } catch (e: any) {
      errors.push({ workspace: w.id, error: String(e?.stderr ?? e?.message ?? e).split('\n').slice(0, 3).join(' ').slice(0, 300) });
    }
  }

  const file: TaskFile = {
    stage,
    generatedAt: new Date().toISOString(),
    maxChunk,
    maxTask,
    tasks: packParts(parts, maxTask, stage),
    empty,
    skipped,
    errors,
  };
  mkdirSync(fleetDir(root), { recursive: true });
  writeFileSync(tasksPath(root, stage), JSON.stringify(file, null, 2));
  return file;
}

export function loadTasks(root: string, stage: FleetStage): TaskFile {
  if (!existsSync(tasksPath(root, stage))) throw new Error(`no plan for stage "${stage}" — run: fleet.ts <root> plan ${stage}`);
  return readJSON(tasksPath(root, stage));
}

const COMMON_RULES = [
  'Do not spawn subagents.',
  'Write valid JSON only: escape every backslash in a string (a regex like \\w must be written \\\\w).',
  'After writing each output file, parse it with node to confirm it is valid JSON.',
];

export function buildPrompt(root: string, stage: FleetStage, task: Task): string {
  const def = STAGES[stage];
  const doc = join(pluginDir(), def.doc);
  const slices = task.parts
    .map((p, i) => {
      const w = listWorkspaces(root).find((x) => x.id === p.workspace);
      const wd = w ? w.dir : p.workspace;
      return `${i + 1}) workspace ${wd} (${p.count} ${def.kind === 'groups' ? 'target groups' : 'items'}; file paths inside the input are relative to it)\n   read:  ${p.inputPath}\n   write: ${p.outputPath}`;
    })
    .join('\n');

  const stageRules: Record<FleetStage, string[]> = {
    judgment: [
      'For EVERY candidate open the cited file at the cited line and check the claim against the actual code.',
      'Write a SPECIFIC one-sentence rationale citing what you saw. A generic rationale reused across candidates is rejected.',
      'Dismiss what the code does not support; lower severity where impact is overstated; use NEEDS_CONTEXT only when it truly depends on code you cannot see.',
      'Each output file is a JSON array with exactly one verdict per input id, in the playbook\'s format.',
    ],
    'discovery-judgment': [
      'For EVERY candidate open the cited file at the cited line and check the claim against the actual code.',
      'Write a SPECIFIC one-sentence rationale citing what you saw. A generic rationale reused across candidates is rejected.',
      'Dismiss what the code does not support; lower severity where impact is overstated (never raise it); use NEEDS_CONTEXT only when it truly depends on code you cannot see.',
      'Each output file is a JSON array with exactly one verdict per input id, in the playbook\'s format.',
    ],
    reconciliation: [
      'Process EVERY target group in each input, exhaustively. Do not pre-filter groups by guessing which sound important.',
      'Each output file is {"findings":[...]} in the playbook\'s finding format. An empty array is a legitimate result for a clean slice.',
    ],
    refute: [
      'Use only each item\'s `context`; do not re-read the file. Uncertainty means STANDS. REFUTED only when you can cite the specific line that disproves it.',
      'Each output file is a JSON array of {id, result, rationale}, one per input id.',
    ],
    holistic: ['Ground every claim in the input; do not invent specifics. Write the file in the exact shape the playbook specifies.'],
  };

  return [
    `You are a CQA ${def.label} subagent. Read ${doc} fully and follow it exactly.`,
    '',
    'Slices:',
    slices,
    '',
    'Rules:',
    ...[...COMMON_RULES, ...stageRules[stage]].map((r) => `- ${r}`),
    '',
    'Reply with one line: per slice, the totals the playbook asks for.',
  ].join('\n');
}

export type TaskState = 'done' | 'partial' | 'missing';
export interface TaskStatus {
  taskId: string;
  state: TaskState;
  missing: string[]; // workspace:chunk with no readable output
}

export function statusStage(root: string, stage: FleetStage): { tasks: TaskStatus[]; done: number; total: number } {
  const tf = loadTasks(root, stage);
  const tasks: TaskStatus[] = tf.tasks.map((t) => {
    const missing = t.parts.filter((p) => !readableOutput(p.outputPath)).map((p) => `${p.workspace}:${p.chunkId}`);
    return { taskId: t.taskId, state: missing.length === 0 ? 'done' : missing.length === t.parts.length ? 'missing' : 'partial', missing };
  });
  return { tasks, done: tasks.filter((t) => t.state === 'done').length, total: tasks.length };
}

function readableOutput(p: string): boolean {
  if (!existsSync(p)) return false;
  return parseAiJson(readFileSync(p, 'utf8')).value !== undefined;
}

export interface IdCheck {
  missing: string[];
  unknown: string[];
  duplicates: string[];
}

export function checkIds(expected: string[], got: string[]): IdCheck {
  const want = new Set(expected);
  const seen = new Set<string>();
  const duplicates: string[] = [];
  const unknown: string[] = [];
  for (const id of got) {
    if (seen.has(id)) duplicates.push(id);
    seen.add(id);
    if (!want.has(id)) unknown.push(id);
  }
  return { missing: expected.filter((id) => !seen.has(id)), unknown, duplicates };
}

export interface MergeReport {
  workspace: string;
  ok: boolean;
  lines: string[];
}

export function mergeStage(root: string, stage: FleetStage, opts: { apply?: boolean; run?: (script: string, dir: string) => string } = {}): MergeReport[] {
  const def = STAGES[stage];
  const tf = loadTasks(root, stage);
  const run = opts.run ?? runScript;
  const all = listWorkspaces(root);
  const byWs = new Map<string, Part[]>();
  for (const t of tf.tasks) for (const p of t.parts) byWs.set(p.workspace, [...(byWs.get(p.workspace) ?? []), p]);
  const reports: MergeReport[] = [];

  const finish = (w: FleetWorkspace, ok: boolean, lines: string[]) => reports.push({ workspace: w.id, ok, lines });

  for (const id of tf.empty) {
    const w = all.find((x) => x.id === id)!;
    // Nothing to review: the apply script still needs an (empty) canonical file.
    writeFileSync(join(w.cqa, def.outputFile), JSON.stringify(def.kind === 'groups' ? { findings: [] } : []));
    const lines = ['nothing to review: wrote an empty ' + def.outputFile];
    let ok = true;
    if (opts.apply && def.apply) ok = applyOne(def, w, run, lines);
    finish(w, ok, lines);
  }

  for (const [wsId, parts] of byWs) {
    const w = all.find((x) => x.id === wsId)!;
    const lines: string[] = [];
    const missing = parts.filter((p) => !readableOutput(p.outputPath)).map((p) => p.chunkId);
    if (missing.length) {
      finish(w, false, [`missing or unreadable output for chunk(s) ${missing.join(', ')} — dispatch them (see: fleet.ts status ${stage}); nothing merged`]);
      continue;
    }
    if (def.kind === 'single') {
      finish(w, true, [`${def.outputFile} written by the subagent and parses`]);
      continue;
    }
    const merged: any[] = [];
    const expectedIds: string[] = [];
    for (const p of parts.sort((a, b) => a.chunkId.localeCompare(b.chunkId))) {
      const parsed = parseAiJson(readFileSync(p.outputPath, 'utf8'));
      if (parsed.repairedText) {
        writeFileSync(p.outputPath, parsed.repairedText);
        lines.push(`chunk ${p.chunkId}: repaired ${parsed.repairs} invalid backslash escape(s)`);
      }
      const v = parsed.value;
      if (def.kind === 'groups') merged.push(...(Array.isArray(v) ? v : v?.findings ?? []));
      else merged.push(...(Array.isArray(v) ? v : v?.verdicts ?? []));
      if (def.kind === 'array') expectedIds.push(...readJSON(p.inputPath).map((x: any) => x.id));
    }
    let ok = true;
    if (def.kind === 'array') {
      const c = checkIds(expectedIds, merged.map((x) => x.id));
      const hardMissing = stage === 'refute' ? [] : c.missing; // refutation: doubt keeps the finding, so a gap only warns
      if (stage === 'refute' && c.missing.length) lines.push(`warning: ${c.missing.length} finding(s) got no refutation verdict and will stand`);
      if (hardMissing.length || c.unknown.length || c.duplicates.length) {
        ok = false;
        if (hardMissing.length) lines.push(`${hardMissing.length} candidate(s) have no verdict: ${hardMissing.slice(0, 5).join(', ')}${hardMissing.length > 5 ? ', ...' : ''}`);
        if (c.unknown.length) lines.push(`${c.unknown.length} verdict id(s) match no candidate: ${c.unknown.slice(0, 5).join(', ')}`);
        if (c.duplicates.length) lines.push(`${c.duplicates.length} id(s) have more than one verdict: ${c.duplicates.slice(0, 5).join(', ')}`);
      }
    }
    if (!ok) {
      finish(w, false, [...lines, 'nothing written']);
      continue;
    }
    writeFileSync(join(w.cqa, def.outputFile), JSON.stringify(def.kind === 'groups' ? { findings: merged } : merged));
    lines.push(`merged ${merged.length} ${def.kind === 'groups' ? 'finding(s)' : 'verdict(s)'} from ${parts.length} chunk(s) into ${def.outputFile}`);
    if (opts.apply && def.apply) ok = applyOne(def, w, run, lines);
    finish(w, ok, lines);
  }
  return reports;
}

function applyOne(def: StageDef, w: FleetWorkspace, run: (script: string, dir: string) => string, lines: string[]): boolean {
  try {
    const out = run(def.apply!, w.dir).trim().split('\n');
    lines.push(`applied: ${out[out.length - 1]}`);
    return true;
  } catch (e: any) {
    lines.push(`${def.apply} refused: ${String(e?.stderr ?? e?.message ?? e).trim().split('\n').slice(0, 3).join(' | ')}`);
    return false;
  }
}

// ---- depth, cost, briefs ----

export function writeAllDepth(root: string): { workspace: string; plan: DepthPlan }[] {
  return listWorkspaces(root)
    .filter((w) => w.adapterId)
    .map((w) => {
      const plan = planDepth(w.workUnits);
      writeDepth(w.cqa, plan);
      return { workspace: w.id, plan };
    });
}

export function recordTokens(root: string, stage: FleetStage, taskId: string, tokens: number, force = false): Record<string, number> {
  const tf = loadTasks(root, stage);
  const task = tf.tasks.find((t) => t.taskId === taskId);
  if (!task) throw new Error(`no task "${taskId}" in the ${stage} plan`);
  if (!force && alreadyRecorded(readLedger(root), stage, taskId)) throw new Error(`tokens for ${taskId} were already recorded; pass --force to record again`);
  const shares = attribute(task.parts.map((p) => ({ workspace: p.workspace, count: p.count })), tokens);
  const now = new Date().toISOString();
  const entries: LedgerEntry[] = Object.entries(shares).map(([workspace, t]) => ({ stage, workspace, tokens: t, task: taskId, at: now }));
  appendLedger(root, entries);
  addTokens(join(root, '.claude', 'cqa'), tokens);
  return shares;
}

export function writeCosts(root: string): { fleetTokens: number; unattributed: number; workspaces: number } {
  const ledger = readLedger(root);
  const r = rollup(ledger);
  const state = loadState(join(root, '.claude', 'cqa'));
  const unattributed = Math.max(0, state.tokens - r.total);
  const all = listWorkspaces(root);
  let n = 0;
  for (const [wsId, v] of Object.entries(r.byWorkspace)) {
    const w = all.find((x) => x.id === wsId);
    if (!w) continue;
    mkdirSync(w.cqa, { recursive: true });
    writeFileSync(
      join(w.cqa, 'cost.json'),
      JSON.stringify(
        buildCostJson({
          tokens: v.total,
          byStage: v.byStage,
          scope: `Subagent tokens attributed to this workspace`,
          capUsd: state.capUsd,
          caveat:
            'Where one subagent covered several workspaces its tokens are split in proportion to the items it handled in each, so a workspace figure is an approximation. Orchestrator tokens are not included.',
        }),
        null,
        2
      )
    );
    n++;
  }
  const fleetTokens = Math.max(state.tokens, r.total);
  const fleet = buildCostJson({
    tokens: fleetTokens,
    byStage: r.byStage,
    scope: `Every subagent dispatched for this fleet run (${Object.keys(r.byWorkspace).length} workspaces with attributed spend)`,
    capUsd: state.capUsd,
    caveat:
      (unattributed > 0 ? `${unattributed.toLocaleString('en-US')} of the tokens were recorded against the budget without a workspace or stage, so they appear in the total but not in the stage breakdown. ` : '') +
      'Orchestrator tokens are not included.',
  });
  mkdirSync(join(root, '.claude', 'cqa'), { recursive: true });
  writeFileSync(join(root, '.claude', 'cqa', 'cost.json'), JSON.stringify(fleet, null, 2));
  return { fleetTokens, unattributed, workspaces: n };
}

export function shareBriefs(root: string): { copied: number; empty: number } {
  const fleetCqa = join(root, '.claude', 'cqa');
  let copied = 0;
  let empty = 0;
  for (const w of listWorkspaces(root).filter((x) => x.adapterId)) {
    mkdirSync(w.cqa, { recursive: true });
    for (const [file, fallback] of [
      ['version-brief.json', { entries: [], note: 'unavailable — no fleet version brief was provided; version-dependent checks had no current-API notes' }],
      ['project-docs-brief.json', { entries: [] }],
    ] as const) {
      const dest = join(w.cqa, file);
      if (existsSync(dest)) continue;
      if (existsSync(join(fleetCqa, file))) {
        copyFileSync(join(fleetCqa, file), dest);
        copied++;
      } else {
        writeFileSync(dest, JSON.stringify(fallback));
        empty++;
      }
    }
  }
  return { copied, empty };
}

// ---- CLI ----

function flag(args: string[], name: string): boolean {
  return args.includes(name);
}
function opt(args: string[], name: string): number | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? Number(args[i + 1]) : undefined;
}
function needStage(s: string | undefined): FleetStage {
  if (!s || !(s in STAGES)) {
    console.error(`[cqa] stage must be one of: ${Object.keys(STAGES).join(', ')}`);
    process.exit(1);
  }
  return s as FleetStage;
}

function main() {
  const [root = process.cwd(), cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'depth') {
    for (const { workspace, plan } of writeAllDepth(root)) console.log(`${plan.tier.padEnd(5)} ${workspace} — ${depthSummary(plan)}`);
    console.log(`\nstages: ${DEPTH_STAGES.join(', ')}`);
  } else if (cmd === 'plan') {
    const stage = needStage(rest[0]);
    const onlyAt = rest.indexOf('--only');
    const tf = planStage(root, stage, {
      maxChunk: opt(rest, '--max-chunk'),
      maxTask: opt(rest, '--max-task'),
      reset: flag(rest, '--reset'),
      only: onlyAt >= 0 ? String(rest[onlyAt + 1] ?? '').split(',').filter(Boolean) : undefined,
    });
    console.log(`[cqa] ${stage}: ${tf.tasks.length} task(s), ${tf.tasks.reduce((n, t) => n + t.items, 0)} items; ${tf.empty.length} workspace(s) with nothing to review; ${tf.skipped.length} skipped`);
    for (const t of tf.tasks) console.log(`  ${t.taskId} (${t.items}): ${t.parts.map((p) => `${p.workspace}#${p.chunkId}(${p.count})`).join(', ')}`);
    for (const s of tf.skipped) console.log(`  skipped ${s.workspace}: ${s.reason}`);
    for (const e of tf.errors) console.log(`  ERROR ${e.workspace}: ${e.error}`);
    if (tf.errors.length) process.exit(1);
  } else if (cmd === 'prompt') {
    const stage = needStage(rest[0]);
    const task = loadTasks(root, stage).tasks.find((t) => t.taskId === rest[1]);
    if (!task) {
      console.error(`[cqa] no task "${rest[1]}" in the ${stage} plan`);
      process.exit(1);
    }
    console.log(buildPrompt(root, stage, task));
  } else if (cmd === 'status') {
    const stage = needStage(rest[0]);
    const s = statusStage(root, stage);
    console.log(`[cqa] ${stage}: ${s.done}/${s.total} task(s) have all their outputs`);
    for (const t of s.tasks.filter((x) => x.state !== 'done')) console.log(`  ${t.taskId} ${t.state}: ${t.missing.join(', ')}`);
    if (s.done < s.total) process.exit(1);
  } else if (cmd === 'merge') {
    const stage = needStage(rest[0]);
    const reports = mergeStage(root, stage, { apply: flag(rest, '--apply') });
    for (const r of reports) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.workspace}: ${r.lines.join('; ')}`);
    if (reports.some((r) => !r.ok)) process.exit(1);
  } else if (cmd === 'tokens') {
    const stage = needStage(rest[0]);
    const shares = recordTokens(root, stage, rest[1], Number(rest[2]), flag(rest, '--force'));
    console.log(`[cqa] ${rest[1]}: ${Number(rest[2]).toLocaleString('en-US')} tokens attributed — ${Object.entries(shares).map(([w, n]) => `${w} ${n}`).join(', ')}`);
  } else if (cmd === 'cost') {
    const c = writeCosts(root);
    console.log(`[cqa] cost: ${c.fleetTokens.toLocaleString('en-US')} tokens (${c.unattributed.toLocaleString('en-US')} unattributed); cost.json written for ${c.workspaces} workspace(s) and the fleet`);
    console.log(`  by stage: ${stageBreakdown(rollup(readLedger(root)).byStage)}`);
  } else if (cmd === 'briefs') {
    const b = shareBriefs(root);
    console.log(`[cqa] briefs: ${b.copied} copied from the fleet brief, ${b.empty} written empty (no fleet brief to copy)`);
  } else {
    console.error('usage: fleet.ts <root> depth | plan <stage> | prompt <stage> <taskId> | status <stage> | merge <stage> [--apply] | tokens <stage> <taskId> <n> | cost | briefs');
    process.exit(1);
  }
}

if (require.main === module) {
  try {
    main();
  } catch (e: any) {
    console.error(`[cqa] ${e?.message ?? e}`);
    process.exit(1);
  }
}
