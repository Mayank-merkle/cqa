import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildRows, buildTasks, budgetLine, emptyState, renderTable } from '../status';

let dir: string;
const put = (rel: string, data: unknown) => {
  const p = join(dir, rel);
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, typeof data === 'string' ? data : JSON.stringify(data));
};
const row = (step: string, state = emptyState()) => buildRows(dir, state).find((r) => r.step === step)!;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cqa-status-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('buildRows', () => {
  it('marks the first step in progress and the rest pending on an empty run', () => {
    const rows = buildRows(dir);
    expect(rows[0].mark).toBe('🔄');
    expect(rows.slice(1).every((r) => r.mark === '⏳')).toBe(true);
  });

  it('derives completion from output files, in order', () => {
    put('manifest.json', { stack: 'next-contentful', workUnits: [{ id: 'u1' }, { id: 'u2' }] });
    put('version-brief.json', {});
    const rows = buildRows(dir);
    expect(row('2').detail).toBe('2 work units, stack: next-contentful');
    expect(rows.find((r) => r.step === '3')!.mark).toBe('✅');
    expect(rows.find((r) => r.step === '3.5')!.mark).toBe('🔄');
    expect(rows.find((r) => r.step === '3.7')!.mark).toBe('⏳');
  });

  it('reports per-file batch progress and only completes when every file is reviewed', () => {
    put('manifest.json', { stack: 's', workUnits: [{ id: 'u1' }] });
    put('version-brief.json', {});
    put('project-docs-brief.json', {});
    put('file-review-input.json', { fileCount: 6, batches: [{ batchId: 'files-001' }, { batchId: 'files-002' }] });
    put('files/files-001.findings.json', { reviewed: ['a', 'b', 'c'], findings: [] });
    let r = row('3.7');
    expect(r.mark).toBe('🔄');
    expect(r.detail).toBe('batch 1/2, 3/6 files reviewed');

    // A batch file that skipped files must not count as done.
    put('files/files-002.findings.json', { reviewed: ['d'], findings: [] });
    expect(row('3.7').mark).toBe('🔄');

    put('files/files-002.findings.json', { reviewed: ['d', 'e', 'f'], findings: [] });
    r = row('3.7');
    expect(r.mark).toBe('✅');
    expect(r.detail).toBe('6 files in 2 batches');
  });

  it('shows per-unit discovery progress', () => {
    put('manifest.json', { stack: 's', workUnits: [{ id: 'u1' }, { id: 'u2' }, { id: 'u3' }] });
    put('units/u1.findings.json', {});
    expect(row('4').detail).toBe('unit 1/3');
  });

  it('lets a manual note add to the in-progress step, and manual done/skip override derivation', () => {
    const state = emptyState();
    state.notes['7'] = 'batch 12/31';
    state.skipped['7.5'] = 'no stories';
    state.done['12'] = 'summary delivered';
    put('manifest.json', { stack: 's', workUnits: [] });
    expect(row('7.5', state).mark).toBe('⏭️');
    expect(row('7.5', state).detail).toBe('no stories');
    expect(row('12', state).mark).toBe('✅');
    // A note only shows on the step currently in progress (step 3 here), not on later pending ones.
    expect(row('7', state).detail).toBe('');
  });
});

describe('buildTasks', () => {
  const tasks = () => buildTasks(buildRows(dir));

  it('fits the task-list item cap and always has exactly one in_progress item mid-run', () => {
    put('manifest.json', { stack: 's', workUnits: [{ id: 'u1' }] });
    const t = tasks();
    expect(t.length).toBeLessThanOrEqual(12);
    expect(t.filter((x) => x.status === 'in_progress')).toHaveLength(1);
  });

  it('carries live progress in the item text so a long stage visibly advances', () => {
    put('manifest.json', { stack: 's', workUnits: [{ id: 'u1' }] });
    put('version-brief.json', {});
    put('project-docs-brief.json', {});
    put('file-review-input.json', { fileCount: 16, batches: [{ batchId: 'a' }, { batchId: 'b' }] });
    put('files/a.findings.json', { reviewed: Array(8).fill('f'), findings: [] });
    const t = tasks();
    const fr = t.find((x) => x.content.startsWith('File review'))!;
    expect(fr.status).toBe('in_progress');
    expect(fr.content).toBe('File review (every file) — batch 1/2, 8/16 files reviewed');
    expect(t.find((x) => x.content.startsWith('Version'))!.status).toBe('completed');
    expect(t.find((x) => x.content.startsWith('Discovery'))!.status).toBe('pending');
  });

  it('marks a grouped item in_progress when only some of its steps are done', () => {
    put('manifest.json', { stack: 's', workUnits: [] });
    put('version-brief.json', {});
    const brief = tasks().find((x) => x.content.startsWith('Version'))!;
    expect(brief.status).toBe('in_progress');
  });

  it('never reports two in_progress items even when later steps show progress', () => {
    put('manifest.json', { stack: 's', workUnits: [{ id: 'u1' }, { id: 'u2' }] });
    put('units/u1.findings.json', {});
    put('discovery-judgment-input.json', [1, 2, 3]);
    expect(tasks().filter((x) => x.status === 'in_progress')).toHaveLength(1);
  });
});

describe('budgetLine', () => {
  it('converts tokens at the blended rate', () => {
    const s = { ...emptyState(), tokens: 1_000_000 };
    expect(budgetLine(s)).toContain('$3.60 / $100');
  });

  it('flags the cap being reached', () => {
    const s = { ...emptyState(), tokens: 30_000_000 };
    expect(budgetLine(s)).toContain('CAP REACHED');
  });
});

describe('renderTable', () => {
  it('renders every step plus the budget line', () => {
    const out = renderTable(buildRows(dir), emptyState());
    expect(out).toContain('| 3.7. File review (per file) |');
    expect(out).toContain('| 12. Verify |');
    expect(out).toContain('Budget: $0.00 / $100');
  });
});
