import { buildFileBatches } from '../prepare-file-review';
import { dedupeFindings, toCandidate } from '../merge-discovery';

const unit = (id: string, files: string[]) => ({ id, files, approxTokens: 0 });

describe('buildFileBatches', () => {
  it('covers every file exactly once, even when units overlap', () => {
    const batches = buildFileBatches(
      { workUnits: [unit('u1', ['a.ts', 'b.ts', 'c.ts']), unit('u2', ['c.ts', 'd.ts'])] },
      2,
    );
    const all = batches.flatMap((b) => b.files);
    expect(all.sort()).toEqual(['a.ts', 'b.ts', 'c.ts', 'd.ts']);
    expect(batches.map((b) => b.batchId)).toEqual(['files-001', 'files-002']);
  });

  it('records which units a batch draws from', () => {
    const [b] = buildFileBatches({ workUnits: [unit('u1', ['a.ts']), unit('u2', ['b.ts'])] }, 8);
    expect(b.unitIds).toEqual(['u1', 'u2']);
  });

  it('returns no batches for an empty manifest and clamps a bad batch size', () => {
    expect(buildFileBatches({ workUnits: [] })).toEqual([]);
    expect(buildFileBatches({ workUnits: [unit('u', ['a.ts', 'b.ts'])] }, 0)).toHaveLength(2);
  });
});

describe('merge of per-file and per-unit findings', () => {
  const f = (category: string, line: number, dimension = 'Reliability') => ({
    category, dimension, severity: 'Medium', file: 'a.ts', line, snippet: 's', description: 'd', suggestedFix: 'x',
  });

  it('drops findings without an anchor', () => {
    expect(toCandidate({ category: 'x', file: 'a.ts' }, 'file-review')).toBeNull();
  });

  it('tags collector provenance', () => {
    expect(toCandidate(f('x', 1), 'file-review')!.collector).toBe('file-review');
    expect(toCandidate(f('x', 1), 'discovery')!.collector).toBe('discovery');
  });

  it('keeps the per-file finding when the unit pass re-reports the same file:line:dimension', () => {
    const fileC = [toCandidate(f('Swallowed error', 10), 'file-review')!];
    const unitC = [toCandidate(f('Silent catch', 10), 'discovery')!, toCandidate(f('Other', 20), 'discovery')!];
    const merged = dedupeFindings(fileC, unitC);
    expect(merged.map((c) => c.category)).toEqual(['Swallowed error', 'Other']);
    expect(merged[0].collector).toBe('file-review');
  });

  it('keeps both when the dimension differs on the same line', () => {
    const merged = dedupeFindings(
      [toCandidate(f('A', 10, 'Security'), 'file-review')!],
      [toCandidate(f('B', 10, 'Performance'), 'discovery')!],
    );
    expect(merged).toHaveLength(2);
  });
});
