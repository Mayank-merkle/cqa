import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildPrompt,
  checkIds,
  isMerged,
  overviewStages,
  unmetRequirements,
  chunkSizes,
  listWorkspaces,
  mergeStage,
  packParts,
  planStage,
  recordTokens,
  selectWorkspaces,
  shareBriefs,
  statusStage,
  writeAllDepth,
  writeCosts,
  type Part,
} from '../fleet';
import { readDepth } from '../depth';
import { readLedger } from '../cost-ledger';

const j = (p: string, v: unknown) => {
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, JSON.stringify(v));
};
const read = (p: string) => JSON.parse(readFileSync(p, 'utf8'));

// Fleet of: a (3 units, full), b (1 unit, light), g (no adapter).
function makeFleet(items: { a: number; b: number; g: number } = { a: 3, b: 2, g: 2 }, merged = true) {
  const root = mkdtempSync(join(tmpdir(), 'cqa-fleet-'));
  j(join(root, '.claude', 'cqa', 'system-manifest.json'), {
    workspaces: [
      { workspace: 'svc/a', adapterId: 'aws-lambda-cdk', workUnits: 3 },
      { workspace: 'svc/b', adapterId: 'aws-lambda-cdk', workUnits: 1 },
      { workspace: 'tools/g', adapterId: null },
    ],
  });
  const mk = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`, severity: 'Medium' }));
  j(join(root, 'svc/a', '.claude/cqa/discovery-judgment-input.json'), mk(items.a, 'a'));
  j(join(root, 'svc/b', '.claude/cqa/discovery-judgment-input.json'), mk(items.b, 'b'));
  j(join(root, 'tools/g', '.claude/cqa/discovery-judgment-input.json'), mk(items.g, 'g'));
  j(join(root, 'tools/g', '.claude/cqa/discovery-findings.json'), []);
  j(join(root, 'svc/a', '.claude/cqa/reconciliation-input.json'), { targetGroups: [{ target: 't1' }, { target: 't2' }] });
  if (merged) {
    // Pretend every earlier stage has been merged, so a test of one stage is not also a test of the ordering rule.
    for (const stage of ['file-review', 'discovery', 'judgment', 'discovery-judgment', 'reconciliation', 'holistic', 'refute']) {
      j(join(root, '.claude/cqa/fleet', `${stage}.merged.json`), { stage, at: '', applied: true, workspaces: ['svc/a', 'svc/b', 'tools/g'] });
    }
  }
  return root;
}
const noPrepare = () => undefined;
const verdictsFor = (ids: string[]) => ids.map((id) => ({ id, verdict: 'CONFIRMED', rationale: `checked ${id}` }));

describe('chunkSizes', () => {
  it('splits into near-equal chunks no larger than max', () => {
    expect(chunkSizes(41, 40)).toEqual([21, 20]);
    expect(chunkSizes(40, 40)).toEqual([40]);
    expect(chunkSizes(100, 40)).toEqual([34, 33, 33]);
    expect(chunkSizes(1, 40)).toEqual([1]);
    expect(chunkSizes(0, 40)).toEqual([]);
  });
});

describe('packParts', () => {
  const part = (workspace: string, count: number): Part => ({ workspace, chunkId: 'c01', count, inputPath: '', outputPath: '' });
  it('packs small chunks together and never exceeds the task size', () => {
    const tasks = packParts([part('a', 37), part('b', 8), part('c', 30), part('d', 15), part('e', 3)], 45, 'x');
    expect(tasks.every((t) => t.items <= 45)).toBe(true);
    expect(tasks.reduce((n, t) => n + t.items, 0)).toBe(93);
    expect(tasks.map((t) => t.taskId)).toEqual(tasks.map((_, i) => `x-0${i + 1}`));
    expect(tasks.length).toBeLessThan(5); // fewer dispatches than chunks
  });
  it('gives an oversized chunk its own task rather than dropping it', () => {
    expect(packParts([part('a', 60)], 45, 'x')).toHaveLength(1);
  });
});

describe('checkIds', () => {
  it('reports missing, unknown and duplicate ids', () => {
    expect(checkIds(['a', 'b', 'c'], ['a', 'a', 'x'])).toEqual({ missing: ['b', 'c'], unknown: ['x'], duplicates: ['a'] });
  });
});

describe('selectWorkspaces', () => {
  it('runs judgment stages everywhere but the multi-unit stages only on full-depth workspaces', () => {
    const ws = listWorkspaces(makeFleet());
    const ids = (s: Parameters<typeof selectWorkspaces>[0]) => selectWorkspaces(s, ws).selected.map((w) => w.id);
    expect(ids('judgment')).toEqual(['svc/a', 'svc/b']); // adapter-less has no static candidates
    expect(ids('discovery-judgment')).toEqual(['svc/a', 'svc/b', 'tools/g']); // including adapter-less per-file findings
    expect(ids('reconciliation')).toEqual(['svc/a']);
    expect(ids('refute')).toEqual(['svc/a']);
    expect(ids('holistic')).toEqual(['svc/a']);
    const rec = selectWorkspaces('reconciliation', ws);
    expect(rec.skipped.find((s) => s.workspace === 'svc/b')?.reason).toMatch(/1 work unit/);
  });
});

describe('writeAllDepth', () => {
  it('writes depth.json for matched workspaces only', () => {
    const root = makeFleet();
    writeAllDepth(root);
    expect(readDepth(join(root, 'svc/a/.claude/cqa'))?.tier).toBe('full');
    expect(readDepth(join(root, 'svc/b/.claude/cqa'))?.tier).toBe('light');
    expect(existsSync(join(root, 'tools/g/.claude/cqa/depth.json'))).toBe(false);
  });
});

describe('planStage', () => {
  it('splits, packs across workspaces and writes the plan', () => {
    const root = makeFleet({ a: 50, b: 8, g: 6 });
    const tf = planStage(root, 'discovery-judgment', { prepare: noPrepare });
    expect(tf.errors).toEqual([]);
    // a: 50 -> 25+25; b: 8; g: 6  => 64 items
    expect(tf.tasks.reduce((n, t) => n + t.items, 0)).toBe(64);
    expect(tf.tasks.every((t) => t.items <= 45)).toBe(true);
    const parts = tf.tasks.flatMap((t) => t.parts);
    expect(parts.map((p) => p.workspace).sort()).toEqual(['svc/a', 'svc/a', 'svc/b', 'tools/g']);
    for (const p of parts) expect(existsSync(p.inputPath)).toBe(true);
    expect(existsSync(join(root, '.claude/cqa/fleet/discovery-judgment.tasks.json'))).toBe(true);
  });

  it('chunks reconciliation by target group and keeps the rest of the input', () => {
    const root = makeFleet();
    const tf = planStage(root, 'reconciliation', { prepare: noPrepare, maxChunk: 1 });
    const parts = tf.tasks.flatMap((t) => t.parts);
    expect(parts).toHaveLength(2);
    expect(read(parts[0].inputPath).targetGroups).toHaveLength(1);
  });

  it('refuses to re-plan over existing agent outputs unless reset', () => {
    const root = makeFleet();
    const tf = planStage(root, 'discovery-judgment', { prepare: noPrepare });
    const p = tf.tasks[0].parts[0];
    j(p.outputPath, []);
    const again = planStage(root, 'discovery-judgment', { prepare: noPrepare });
    expect(again.errors.length).toBeGreaterThan(0);
    expect(planStage(root, 'discovery-judgment', { prepare: noPrepare, reset: true }).errors).toEqual([]);
  });

  it('records a workspace with nothing to review instead of dropping it', () => {
    const root = makeFleet({ a: 0, b: 3, g: 0 });
    const tf = planStage(root, 'discovery-judgment', { prepare: noPrepare });
    expect(tf.empty.sort()).toEqual(['svc/a', 'tools/g']);
  });
});

describe('status and merge', () => {
  function planned() {
    const root = makeFleet({ a: 50, b: 8, g: 6 });
    const tf = planStage(root, 'discovery-judgment', { prepare: noPrepare });
    return { root, tf };
  }
  const fillAll = (tf: ReturnType<typeof planStage>, skip: (p: Part) => boolean = () => false) => {
    for (const p of tf.tasks.flatMap((t) => t.parts)) if (!skip(p)) j(p.outputPath, verdictsFor(read(p.inputPath).map((x: any) => x.id)));
  };

  it('status shows which task has no output (the batch that was never dispatched)', () => {
    const { root, tf } = planned();
    const target = tf.tasks.flatMap((t) => t.parts)[0];
    fillAll(tf, (p) => p === target || (p.workspace === target.workspace && p.chunkId === target.chunkId));
    const s = statusStage(root, 'discovery-judgment');
    expect(s.done).toBeLessThan(s.total);
    expect(s.tasks.flatMap((t) => t.missing)).toContain(`${target.workspace}:${target.chunkId}`);
  });

  it('merges per workspace into the canonical file and applies', () => {
    const { root, tf } = planned();
    fillAll(tf);
    const applied: string[] = [];
    const reports = mergeStage(root, 'discovery-judgment', {
      apply: true,
      run: (script, dir) => {
        applied.push(`${script}@${dir}`);
        return 'applied ok\n';
      },
    });
    expect(reports.every((r) => r.ok)).toBe(true);
    expect(read(join(root, 'svc/a/.claude/cqa/discovery-verdicts.json'))).toHaveLength(50);
    expect(applied).toHaveLength(3);
  });

  it('refuses to merge a workspace with a missing chunk and writes nothing for it', () => {
    const { root, tf } = planned();
    const missing = tf.tasks.flatMap((t) => t.parts).find((p) => p.workspace === 'svc/a')!;
    fillAll(tf, (p) => p === missing);
    const reports = mergeStage(root, 'discovery-judgment');
    const a = reports.find((r) => r.workspace === 'svc/a')!;
    expect(a.ok).toBe(false);
    expect(a.lines.join(' ')).toMatch(/missing or unreadable/);
    expect(existsSync(join(root, 'svc/a/.claude/cqa/discovery-verdicts.json'))).toBe(false);
    expect(reports.find((r) => r.workspace === 'svc/b')!.ok).toBe(true);
  });

  it('rejects verdicts for ids that were never in the input, and gaps', () => {
    const { root, tf } = planned();
    fillAll(tf);
    const p = tf.tasks.flatMap((t) => t.parts).find((x) => x.workspace === 'svc/b')!;
    j(p.outputPath, verdictsFor(['b0', 'nope'])); // b1.. missing, 'nope' unknown
    const b = mergeStage(root, 'discovery-judgment').find((r) => r.workspace === 'svc/b')!;
    expect(b.ok).toBe(false);
    expect(b.lines.join(' ')).toMatch(/no verdict/);
    expect(b.lines.join(' ')).toMatch(/match no candidate/);
  });

  it('repairs bare backslashes an agent left in its output', () => {
    const { root, tf } = planned();
    fillAll(tf);
    const p = tf.tasks.flatMap((t) => t.parts).find((x) => x.workspace === 'tools/g')!;
    const ids = read(p.inputPath).map((x: any) => x.id);
    writeFileSync(p.outputPath, '[' + ids.map((id: string) => `{"id":"${id}","verdict":"CONFIRMED","rationale":"regex /^[\\w-]+$/ is fine"}`).join(',') + ']');
    const g = mergeStage(root, 'discovery-judgment').find((r) => r.workspace === 'tools/g')!;
    expect(g.ok).toBe(true);
    expect(g.lines.join(' ')).toMatch(/repaired/);
  });

  it('writes an empty canonical file for a workspace with nothing to review so apply still works', () => {
    const root = makeFleet({ a: 0, b: 2, g: 0 });
    const tf = planStage(root, 'discovery-judgment', { prepare: noPrepare });
    for (const p of tf.tasks.flatMap((t) => t.parts)) j(p.outputPath, verdictsFor(read(p.inputPath).map((x: any) => x.id)));
    mergeStage(root, 'discovery-judgment');
    expect(read(join(root, 'svc/a/.claude/cqa/discovery-verdicts.json'))).toEqual([]);
  });

  it('merges reconciliation findings from {findings} files', () => {
    const root = makeFleet();
    const tf = planStage(root, 'reconciliation', { prepare: noPrepare, maxChunk: 1 });
    tf.tasks.flatMap((t) => t.parts).forEach((p, i) => j(p.outputPath, { findings: [{ category: `c${i}` }] }));
    mergeStage(root, 'reconciliation');
    expect(read(join(root, 'svc/a/.claude/cqa/reconciliation.json')).findings).toHaveLength(2);
  });
});

describe('buildPrompt', () => {
  it('names the playbook, every slice path, and demands specific rationales', () => {
    const root = makeFleet();
    const tf = planStage(root, 'discovery-judgment', { prepare: noPrepare });
    const prompt = buildPrompt(root, 'discovery-judgment', tf.tasks[0]);
    expect(prompt).toMatch(/DISCOVERY_JUDGMENT\.md/);
    for (const p of tf.tasks[0].parts) {
      expect(prompt).toContain(p.inputPath);
      expect(prompt).toContain(p.outputPath);
    }
    expect(prompt).toMatch(/SPECIFIC one-sentence rationale/);
    expect(prompt).toMatch(/escape every backslash/);
  });
});

describe('token attribution and cost rollup', () => {
  it('splits a packed task across its workspaces and refuses to record it twice', () => {
    const root = makeFleet({ a: 50, b: 8, g: 6 });
    const tf = planStage(root, 'discovery-judgment', { prepare: noPrepare });
    const packed = tf.tasks.find((t) => new Set(t.parts.map((p) => p.workspace)).size > 1)!;
    const shares = recordTokens(root, 'discovery-judgment', packed.taskId, 100000);
    expect(Object.values(shares).reduce((a, b) => a + b, 0)).toBe(100000);
    expect(readLedger(root).every((e) => e.task === packed.taskId)).toBe(true);
    expect(() => recordTokens(root, 'discovery-judgment', packed.taskId, 100000)).toThrow(/already recorded/);
    expect(() => recordTokens(root, 'discovery-judgment', 'nope-99', 1)).toThrow(/no task/);
  });

  it('writes per-workspace and fleet cost.json from the ledger', () => {
    const root = makeFleet({ a: 50, b: 8, g: 6 });
    const tf = planStage(root, 'discovery-judgment', { prepare: noPrepare });
    for (const t of tf.tasks) recordTokens(root, 'discovery-judgment', t.taskId, 90000);
    const c = writeCosts(root);
    expect(c.fleetTokens).toBe(90000 * tf.tasks.length);
    expect(c.unattributed).toBe(0);
    const ws = read(join(root, 'svc/a/.claude/cqa/cost.json'));
    expect(ws.measured.tokens).toBeGreaterThan(0);
    expect(ws.measured.description).toMatch(/discovery-judgment/);
    const fleet = read(join(root, '.claude/cqa/cost.json'));
    expect(fleet.measured.tokens).toBe(c.fleetTokens);
    expect(fleet.costEstimateUsd.central).toBeCloseTo((c.fleetTokens * 3.6) / 1e6, 1);
  });

  it('reports tokens that were budgeted without attribution instead of hiding them', () => {
    const root = makeFleet();
    j(join(root, '.claude/cqa/status.json'), { tokens: 500000, capUsd: 100, notes: {}, done: {}, skipped: {} });
    const c = writeCosts(root);
    expect(c.unattributed).toBe(500000);
    expect(read(join(root, '.claude/cqa/cost.json')).caveat).toMatch(/without a workspace or stage/);
  });
});

describe('shareBriefs', () => {
  it('copies a fleet brief where present and writes an explicit empty one otherwise', () => {
    const root = makeFleet();
    j(join(root, '.claude/cqa/version-brief.json'), { entries: [{ package: 'aws-cdk-lib' }] });
    const r = shareBriefs(root);
    expect(read(join(root, 'svc/a/.claude/cqa/version-brief.json')).entries).toHaveLength(1);
    expect(read(join(root, 'svc/a/.claude/cqa/project-docs-brief.json')).entries).toEqual([]);
    expect(r.copied).toBe(2);
    expect(r.empty).toBe(2);
  });

  it('never overwrites a brief a workspace already has', () => {
    const root = makeFleet();
    j(join(root, 'svc/a/.claude/cqa/version-brief.json'), { entries: [{ package: 'own' }] });
    j(join(root, '.claude/cqa/version-brief.json'), { entries: [] });
    shareBriefs(root);
    expect(read(join(root, 'svc/a/.claude/cqa/version-brief.json')).entries[0].package).toBe('own');
  });
});

describe('planStage --only', () => {
  it('plans just the named workspaces and rejects unknown ids', () => {
    const root = makeFleet();
    const tf = planStage(root, 'discovery-judgment', { prepare: noPrepare, only: ['tools/g'] });
    expect(tf.tasks.flatMap((t) => t.parts).map((p) => p.workspace)).toEqual(['tools/g']);
    expect(existsSync(join(root, 'svc/a/.claude/cqa/fleet'))).toBe(false); // the others were not touched
    expect(() => planStage(root, 'discovery-judgment', { prepare: noPrepare, only: ['nope'] })).toThrow(/no such workspace/);
  });
});

describe('paths handed to subagents', () => {
  it('are absolute even when the fleet root was given relative to the working directory', () => {
    const root = makeFleet();
    const rel = require('node:path').relative(process.cwd(), root);
    const tf = planStage(rel, 'discovery-judgment', { prepare: noPrepare });
    const parts = tf.tasks.flatMap((t) => t.parts);
    expect(parts.length).toBeGreaterThan(0);
    for (const p of parts) {
      expect(require('node:path').isAbsolute(p.inputPath)).toBe(true);
      expect(require('node:path').isAbsolute(p.outputPath)).toBe(true);
    }
    expect(buildPrompt(rel, 'discovery-judgment', tf.tasks[0])).not.toMatch(/workspace \.\./);
  });
});

// ---- stage order, batches and units ----

const approve = (root: string, stage: string, workspaces = ['svc/a', 'svc/b', 'tools/g']) =>
  j(join(root, '.claude/cqa/fleet', `${stage}.merged.json`), { stage, at: '', applied: true, workspaces });

describe('stage order is enforced at plan time', () => {
  it('refuses to plan a stage whose prerequisites have not been merged, and says which', () => {
    const root = makeFleet(undefined, false);
    expect(() => planStage(root, 'discovery-judgment', { prepare: noPrepare })).toThrow(/cannot plan "discovery-judgment".*file-review.*discovery/s);
    expect(() => planStage(root, 'refute', { prepare: noPrepare })).toThrow(/judgment.*discovery-judgment.*reconciliation/s);
  });

  it('can be bypassed on purpose', () => {
    const root = makeFleet(undefined, false);
    expect(planStage(root, 'discovery-judgment', { prepare: noPrepare, ignoreOrder: true }).tasks.length).toBeGreaterThan(0);
  });

  it('does not make a light workspace wait for a stage it never runs', () => {
    const root = makeFleet(undefined, false);
    // svc/b is light (1 unit): it skips reconciliation, so refutation must not wait on it.
    approve(root, 'judgment');
    approve(root, 'discovery-judgment');
    approve(root, 'reconciliation', ['svc/a']);
    const all = listWorkspaces(root);
    const refute = selectWorkspaces('refute', all).selected;
    expect(refute.map((w) => w.id)).toEqual(['svc/a']);
    expect(unmetRequirements(root, 'refute', refute, all)).toEqual([]);
  });

  it('only waits on adapter-less workspaces for the stages they take part in', () => {
    const root = makeFleet(undefined, false);
    approve(root, 'file-review');
    approve(root, 'discovery', ['svc/a', 'svc/b']); // adapter-less has no discovery stage
    const all = listWorkspaces(root);
    const sel = selectWorkspaces('discovery-judgment', all).selected;
    expect(unmetRequirements(root, 'discovery-judgment', sel, all)).toEqual([]);
  });

  it('an unapplied merge does not count for a stage that has an apply step', () => {
    const root = makeFleet(undefined, false);
    j(join(root, '.claude/cqa/fleet/judgment.merged.json'), { stage: 'judgment', at: '', applied: false, workspaces: ['svc/a'] });
    expect(isMerged(root, 'judgment', 'svc/a')).toBe(false);
    approve(root, 'judgment');
    expect(isMerged(root, 'judgment', 'svc/a')).toBe(true);
  });

  it('re-planning a stage invalidates that workspace\'s earlier merge', () => {
    const root = makeFleet();
    expect(isMerged(root, 'judgment', 'svc/a')).toBe(true);
    planStage(root, 'judgment', { prepare: noPrepare, only: ['svc/a'] });
    expect(isMerged(root, 'judgment', 'svc/a')).toBe(false);
    expect(isMerged(root, 'judgment', 'svc/b')).toBe(true);
  });

  it('a successful merge records the workspaces and the overview shows it', () => {
    const root = makeFleet(undefined, false);
    approve(root, 'file-review');
    approve(root, 'discovery', ['svc/a', 'svc/b']);
    const tf = planStage(root, 'discovery-judgment', { prepare: noPrepare });
    for (const p of tf.tasks.flatMap((t) => t.parts)) j(p.outputPath, verdictsFor(read(p.inputPath).map((x: any) => x.id)));
    mergeStage(root, 'discovery-judgment', { apply: true, run: () => 'ok\n' });
    const row = overviewStages(root).find((r) => r.stage === 'discovery-judgment')!;
    expect(row).toMatchObject({ planned: true, applies: 3, merged: 3 });
    expect(row.tasksDone).toBe(row.tasksTotal);
    expect(overviewStages(root).find((r) => r.stage === 'holistic')).toMatchObject({ planned: false, merged: 0 });
  });
});

function withFileReviewAndUnits(root: string) {
  const batches = (ids: string[][]) => ({ batches: ids.map((files, i) => ({ batchId: `files-00${i + 1}`, files })), fileCount: ids.flat().length });
  j(join(root, 'svc/a/.claude/cqa/file-review-input.json'), batches([['a1.js', 'a2.js'], ['a3.js']]));
  j(join(root, 'svc/b/.claude/cqa/file-review-input.json'), batches([['b1.js']]));
  j(join(root, 'tools/g/.claude/cqa/file-review-input.json'), batches([['g1.js', 'g2.js', 'g3.js']]));
  const unit = (id: string, n: number) => ({ id, files: Array.from({ length: n }, (_, i) => `${id}-${i}.js`) });
  j(join(root, 'svc/a/.claude/cqa/manifest.json'), { stack: 'aws-lambda-cdk', workUnits: [unit('unit-001', 3), unit('unit-002', 30), unit('unit-003', 2)] });
  j(join(root, 'svc/b/.claude/cqa/manifest.json'), { stack: 'aws-lambda-cdk', workUnits: [unit('unit-001', 4)] });
  j(join(root, 'tools/g/.claude/cqa/manifest.json'), { stack: 'generic', workUnits: [unit('all-files', 3)] });
}

describe('file-review (batches)', () => {
  const batchOut = (id: string, files: string[], extra: object = {}) => ({ batchId: id, reviewed: files, findings: [], ...extra });

  it('plans every batch of every workspace, adapter-less included, and packs by file count', () => {
    const root = makeFleet(undefined, false);
    withFileReviewAndUnits(root);
    const tf = planStage(root, 'file-review', { prepare: noPrepare });
    const parts = tf.tasks.flatMap((t) => t.parts);
    expect(parts.map((p) => `${p.workspace}:${p.chunkId}`).sort()).toEqual(['svc/a:files-001', 'svc/a:files-002', 'svc/b:files-001', 'tools/g:files-001']);
    expect(tf.tasks.every((t) => t.items <= 16)).toBe(true);
    expect(parts.find((p) => p.workspace === 'svc/a' && p.chunkId === 'files-001')!.outputPath).toMatch(/files[\\/]files-001\.findings\.json$/);
    expect(tf.tasks.length).toBeLessThan(parts.length); // small batches share a dispatch
  });

  it('leaves out batches that already have a readable output, so a re-plan resumes', () => {
    const root = makeFleet(undefined, false);
    withFileReviewAndUnits(root);
    j(join(root, 'svc/a/.claude/cqa/files/files-001.findings.json'), batchOut('files-001', ['a1.js', 'a2.js']));
    const tf = planStage(root, 'file-review', { prepare: noPrepare });
    expect(tf.alreadyDone).toBe(1);
    expect(tf.tasks.flatMap((t) => t.parts).map((p) => `${p.workspace}:${p.chunkId}`)).not.toContain('svc/a:files-001');
    expect(planStage(root, 'file-review', { prepare: noPrepare, reset: true }).alreadyDone).toBe(0);
  });

  it('fails the merge naming a file the agent silently skipped, and applies nothing', () => {
    const root = makeFleet(undefined, false);
    withFileReviewAndUnits(root);
    const tf = planStage(root, 'file-review', { prepare: noPrepare });
    for (const p of tf.tasks.flatMap((t) => t.parts)) {
      const files = read(p.inputPath).batches.find((b: any) => b.batchId === p.chunkId).files as string[];
      j(p.outputPath, batchOut(p.chunkId, p.workspace === 'tools/g' ? files.slice(0, 2) : files)); // drop g3.js
    }
    const ran: string[] = [];
    const reports = mergeStage(root, 'file-review', { apply: true, run: (s) => (ran.push(s), 'ok') });
    const g = reports.find((r) => r.workspace === 'tools/g')!;
    expect(g.ok).toBe(false);
    expect(g.lines.join(' ')).toMatch(/missing from "reviewed".*g3\.js/);
    expect(reports.filter((r) => r.ok).map((r) => r.workspace).sort()).toEqual(['svc/a', 'svc/b']);
    expect(ran.length).toBe(2); // validate-ai-output ran only for the two clean workspaces
    expect(isMerged(root, 'file-review', 'tools/g')).toBe(false);
    expect(isMerged(root, 'file-review', 'svc/a')).toBe(true);
  });

  it('runs validate-ai-output with --fix as the post-merge step', () => {
    const root = makeFleet(undefined, false);
    withFileReviewAndUnits(root);
    const tf = planStage(root, 'file-review', { prepare: noPrepare, only: ['svc/b'] });
    for (const p of tf.tasks.flatMap((t) => t.parts)) j(p.outputPath, batchOut(p.chunkId, ['b1.js']));
    const calls: string[][] = [];
    mergeStage(root, 'file-review', { apply: true, run: (s, d, ...extra) => (calls.push([s, ...extra]), 'ok') });
    expect(calls).toEqual([['validate-ai-output.ts', 'files', '--fix']]);
  });
});

describe('discovery (units)', () => {
  const unitOut = (id: string, extra: object = {}) => ({ unitId: id, summary: 'does a thing', findings: [], ...extra });

  it('plans one entry per work unit of matched workspaces only, weighting small units lightly', () => {
    const root = makeFleet(undefined, false);
    withFileReviewAndUnits(root);
    approve(root, 'file-review');
    const tf = planStage(root, 'discovery', { prepare: noPrepare });
    const parts = tf.tasks.flatMap((t) => t.parts);
    expect(parts.map((p) => `${p.workspace}:${p.chunkId}`).sort()).toEqual(['svc/a:unit-001', 'svc/a:unit-002', 'svc/a:unit-003', 'svc/b:unit-001']);
    expect(parts.some((p) => p.workspace === 'tools/g')).toBe(false); // adapter-less has no discovery
    expect(parts.find((p) => p.chunkId === 'unit-002')!.count).toBe(30);
    expect(parts.find((p) => p.chunkId === 'unit-003')!.count).toBe(20); // floor: at most two small units per dispatch
    expect(parts.find((p) => p.chunkId === 'unit-002')!.outputPath).toMatch(/units[\\/]unit-002\.findings\.json$/);
  });

  it('refuses to plan before file review has been merged', () => {
    const root = makeFleet(undefined, false);
    withFileReviewAndUnits(root);
    expect(() => planStage(root, 'discovery', { prepare: noPrepare })).toThrow(/file-review/);
  });

  it('rejects a unit whose id or summary is wrong, then runs validate and merge-discovery when clean', () => {
    const root = makeFleet(undefined, false);
    withFileReviewAndUnits(root);
    approve(root, 'file-review');
    const tf = planStage(root, 'discovery', { prepare: noPrepare });
    for (const p of tf.tasks.flatMap((t) => t.parts)) {
      const bad = p.workspace === 'svc/b' ? { unitId: 'unit-099', summary: '' } : {};
      j(p.outputPath, unitOut(p.chunkId, bad));
    }
    const calls: string[] = [];
    const reports = mergeStage(root, 'discovery', { apply: true, run: (s, d, ...e) => (calls.push([s, ...e].join(' ')), 'ok') });
    const b = reports.find((r) => r.workspace === 'svc/b')!;
    expect(b.ok).toBe(false);
    expect(b.lines.join(' ')).toMatch(/unitId is "unit-099"/);
    expect(b.lines.join(' ')).toMatch(/missing unit summary/);
    const a = reports.find((r) => r.workspace === 'svc/a')!;
    expect(a.ok).toBe(true);
    expect(calls).toEqual(['validate-ai-output.ts units --fix', 'merge-discovery.ts']);
    expect(isMerged(root, 'discovery', 'svc/a')).toBe(true);
    expect(isMerged(root, 'discovery', 'svc/b')).toBe(false);
  });

  it('writes prompts that name the unit, its list, the briefs and the playbooks', () => {
    const root = makeFleet(undefined, false);
    withFileReviewAndUnits(root);
    approve(root, 'file-review');
    const tf = planStage(root, 'discovery', { prepare: noPrepare });
    const prompt = buildPrompt(root, 'discovery', tf.tasks[0]);
    expect(prompt).toMatch(/DISCOVERY\.md/);
    expect(prompt).toMatch(/work unit unit-00\d/);
    expect(prompt).toMatch(/version-brief\.json/);
    expect(prompt).toMatch(/do not repeat them/);
    const review = buildPrompt(root, 'file-review', (planStage(root, 'file-review', { prepare: noPrepare, ignoreOrder: true }).tasks[0]));
    expect(review).toMatch(/FILE_REVIEW\.md/);
    expect(review).toMatch(/DISCOVERY\.md/); // the stack's "Look for" list
    expect(review).toMatch(/silently skipped/);
  });
});

describe('bootstrapPrompt', () => {
  it('is short, and tells the agent exactly which command prints its real prompt', () => {
    const root = makeFleet();
    const tf = planStage(root, 'discovery-judgment', { prepare: noPrepare });
    const id = tf.tasks[0].taskId;
    const { bootstrapPrompt } = require('../fleet');
    const boot = bootstrapPrompt(root, 'discovery-judgment', id);
    expect(boot).toContain(`prompt discovery-judgment ${id}`);
    expect(boot).toContain('fleet.ts');
    expect(require('node:path').isAbsolute(boot.match(/tsx "([^"]+fleet\.ts)"/)![1])).toBe(true);
    expect(boot.length).toBeLessThan(buildPrompt(root, 'discovery-judgment', tf.tasks[0]).length);
    expect(boot.length).toBeLessThan(700);
  });
});
