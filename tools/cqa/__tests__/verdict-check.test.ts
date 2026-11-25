import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blockingProblems, checkVerdicts, loadExpected, lowerSeverity } from '../verdict-check';

const exp = (...ids: string[]) => ids.map((id) => ({ id, severity: 'Medium' as const }));
const v = (id: string, verdict = 'CONFIRMED') => ({ id, verdict, rationale: 'because' });

describe('checkVerdicts', () => {
  it('reports no problems when every expected id has exactly one valid verdict', () => {
    const p = checkVerdicts(exp('a', 'b'), [v('a'), v('b', 'FALSE_POSITIVE')]);
    expect(blockingProblems(p)).toEqual([]);
  });

  it('flags a candidate with no verdict as missing, and blocks on it unless allowed', () => {
    const p = checkVerdicts(exp('a', 'b'), [v('a')]);
    expect(p.missing).toEqual(['b']);
    expect(blockingProblems(p)).toHaveLength(1);
    expect(blockingProblems(p, true)).toEqual([]);
  });

  it('flags verdict ids that match nothing (the symptom of ids regenerated after judging)', () => {
    const p = checkVerdicts(exp('new-id'), [v('old-id')]);
    expect(p.unknown).toEqual(['old-id']);
    expect(p.missing).toEqual(['new-id']);
    expect(blockingProblems(p, true).join(' ')).toMatch(/match no candidate/);
  });

  it('flags duplicate verdicts for one id', () => {
    const p = checkVerdicts(exp('a'), [v('a'), v('a', 'FALSE_POSITIVE')]);
    expect(p.duplicates).toEqual(['a']);
    expect(blockingProblems(p)).not.toEqual([]);
  });

  it('flags an unrecognised verdict value, a bad severity and a missing rationale', () => {
    const p = checkVerdicts(exp('a', 'b', 'c'), [
      { id: 'a', verdict: 'MAYBE', rationale: 'x' },
      { id: 'b', verdict: 'CONFIRMED', severity: 'Severe', rationale: 'x' },
      { id: 'c', verdict: 'CONFIRMED', rationale: '  ' },
    ]);
    expect(p.invalid.map((i) => i.id).sort()).toEqual(['a', 'b', 'c']);
  });

  it('flags a severity raised above the candidate only when raising is disallowed', () => {
    const verdicts = [{ id: 'a', verdict: 'CONFIRMED', severity: 'High', rationale: 'x' }];
    expect(checkVerdicts(exp('a'), verdicts, [], { allowRaise: false }).raised).toEqual(['a']);
    expect(checkVerdicts(exp('a'), verdicts, [], { allowRaise: true }).raised).toEqual([]);
    expect(blockingProblems(checkVerdicts(exp('a'), verdicts, [], { allowRaise: false }))).toEqual([]); // clamped, not blocking
  });

  it('validates refute results against STANDS/REFUTED', () => {
    const ok = checkVerdicts(exp('a'), [{ id: 'a', result: 'STANDS', rationale: 'x' }], [], { kind: 'refute' });
    const bad = checkVerdicts(exp('a'), [{ id: 'a', result: 'CONFIRMED', rationale: 'x' }], [], { kind: 'refute' });
    expect(blockingProblems(ok)).toEqual([]);
    expect(bad.invalid[0].problem).toMatch(/STANDS or REFUTED/);
  });
});

describe('loadExpected', () => {
  it('falls back to the candidates when no input file was prepared', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cqa-vc-'));
    const { expected, stale } = loadExpected(join(dir, 'nope.json'), exp('a'));
    expect(expected.map((e) => e.id)).toEqual(['a']);
    expect(stale).toEqual([]);
  });

  it('treats the prepared input as authoritative and marks ids missing from the candidates as stale', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cqa-vc-'));
    const input = join(dir, 'in.json');
    writeFileSync(input, JSON.stringify([{ id: 'old-1', severity: 'Low' }, { id: 'kept', severity: 'Low' }]));
    const { expected, stale } = loadExpected(input, exp('kept', 'regenerated'));
    expect(expected.map((e) => e.id)).toEqual(['old-1', 'kept']);
    expect(stale).toEqual(['old-1']);
    const p = checkVerdicts(expected, [v('old-1'), v('kept')], stale);
    expect(blockingProblems(p).join(' ')).toMatch(/regenerated/);
  });
});

describe('lowerSeverity', () => {
  it('keeps the original when the proposal is higher, takes it when equal or lower', () => {
    expect(lowerSeverity('High', 'Medium')).toBe('Medium');
    expect(lowerSeverity('Low', 'Medium')).toBe('Low');
    expect(lowerSeverity('Medium', 'Medium')).toBe('Medium');
    expect(lowerSeverity(undefined, 'High')).toBe('High');
  });
});
