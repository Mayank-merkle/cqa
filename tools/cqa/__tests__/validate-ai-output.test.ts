import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkAnchor, parseAiJson, repairInvalidEscapes, validateFindingShape, validateRepo } from '../validate-ai-output';

describe('repairInvalidEscapes', () => {
  it('doubles a bare backslash but leaves valid escapes alone', () => {
    const bad = '{"s":"/^[\\w-]+$/ and \\d"}';
    const { text, repaired } = repairInvalidEscapes(bad);
    expect(repaired).toBe(2);
    expect(JSON.parse(text).s).toBe('/^[\\w-]+$/ and \\d');
    const fine = '{"s":"line1\\nline2 \\"q\\" \\\\ \\u0041"}';
    expect(repairInvalidEscapes(fine)).toEqual({ text: fine, repaired: 0 });
  });

  it('does not mistake the second half of a valid \\\\ pair for the start of a bad escape', () => {
    const valid = '{"s":"C:\\\\dir\\\\w"}'; // JSON for C:\dir\w
    expect(repairInvalidEscapes(valid).repaired).toBe(0);
    expect(JSON.parse(valid).s).toBe('C:\\dir\\w');
  });
});

describe('parseAiJson', () => {
  it('parses valid JSON as-is', () => {
    expect(parseAiJson('{"a":1}')).toEqual({ value: { a: 1 } });
  });
  it('recovers JSON that only had bare backslashes, and reports how many it repaired', () => {
    const r = parseAiJson('{"fix":"use /^\\d+$/"}');
    expect(r.value.fix).toBe('use /^\\d+$/');
    expect(r.repairs).toBe(1);
  });
  it('returns the original parse error when repair cannot help', () => {
    expect(parseAiJson('{"a":').error).toMatch(/JSON|Unexpected/);
  });
});

describe('validateFindingShape', () => {
  const good = { file: 'src/a.js', line: 3, snippet: 'x', category: 'c', description: 'd', severity: 'Low' };
  it('accepts a well-formed finding', () => {
    expect(validateFindingShape(good)).toEqual([]);
  });
  it('rejects absolute, drive-lettered and backslashed file paths', () => {
    for (const file of ['/etc/a.js', 'C:/x/a.js', 'src\\a.js']) expect(validateFindingShape({ ...good, file }).join()).toMatch(/repo-relative/);
  });
  it('rejects a bad line, severity and missing fields', () => {
    expect(validateFindingShape({ ...good, line: 0 }).join()).toMatch(/line/);
    expect(validateFindingShape({ ...good, severity: 'Severe' }).join()).toMatch(/severity/);
    expect(validateFindingShape({ file: 'a.js' }).length).toBeGreaterThan(3);
  });
});

describe('checkAnchor', () => {
  const lines = ['one', 'const total = compute(a, b);', 'three', 'four', 'five', 'six', 'seven', 'eight', 'const total = compute(a, b);'.replace('total', 'other')];
  it('accepts the exact line and a snippet within the window', () => {
    expect(checkAnchor(lines, 2, 'const total = compute(a, b);').ok).toBe(true);
    expect(checkAnchor(lines, 4, 'const total = compute(a, b);').ok).toBe(true);
  });
  it('rejects a line past the end of the file and suggests the unique real line', () => {
    const r = checkAnchor(lines, 556, 'const total = compute(a, b);');
    expect(r.ok).toBe(false);
    expect(r.problem).toMatch(/past the end/);
    expect(r.suggestedLine).toBe(2);
  });
  it('does not guess when the snippet appears more than once', () => {
    // two matches (lines 1 and 12), neither within 3 lines of the cited line 6
    const dup = ['x = 1;', ...Array(10).fill('pad'), 'x = 1;'];
    const r = checkAnchor(dup, 6, 'x = 1;');
    expect(r.ok).toBe(false);
    expect(r.suggestedLine).toBeUndefined();
  });
  it('reports a missing file', () => {
    expect(checkAnchor(null, 1, 'x').problem).toMatch(/does not exist/);
  });
});

describe('validateRepo', () => {
  function makeRepo() {
    const root = mkdtempSync(join(tmpdir(), 'cqa-validate-'));
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, '.claude', 'cqa', 'units'), { recursive: true });
    mkdirSync(join(root, '.claude', 'cqa', 'files'), { recursive: true });
    writeFileSync(join(root, 'src', 'a.js'), ['// header', 'const a = 1;', 'const b = /^[a-z]+$/.test(a);', 'export default b;'].join('\n'));
    const cqa = join(root, '.claude', 'cqa');
    writeFileSync(join(cqa, 'manifest.json'), JSON.stringify({ workUnits: [{ id: 'unit-001', files: ['src/a.js'] }] }));
    writeFileSync(join(cqa, 'file-review-input.json'), JSON.stringify({ batches: [{ batchId: 'files-001', files: ['src/a.js', 'src/b.js'] }] }));
    return { root, cqa };
  }
  const finding = (extra: object = {}) => ({ category: 'c', dimension: 'Reliability', severity: 'Medium', file: 'src/a.js', line: 3, snippet: 'const b = /^[a-z]+$/.test(a);', description: 'd', suggestedFix: 'f', ...extra });

  it('passes a clean unit and flags nothing', () => {
    const { root, cqa } = makeRepo();
    writeFileSync(join(cqa, 'units', 'unit-001.findings.json'), JSON.stringify({ unitId: 'unit-001', summary: 's', findings: [finding()] }));
    const { issues } = validateRepo(root, ['units'], false);
    expect(issues.filter((i) => i.level === 'error')).toEqual([]);
  });

  it('flags a unit file that is missing, has no summary, or the wrong unitId', () => {
    const { root, cqa } = makeRepo();
    expect(validateRepo(root, ['units'], false).issues[0].message).toMatch(/missing/);
    writeFileSync(join(cqa, 'units', 'unit-001.findings.json'), JSON.stringify({ unitId: 'unit-009', findings: [] }));
    const msgs = validateRepo(root, ['units'], false).issues.map((i) => i.message).join(' | ');
    expect(msgs).toMatch(/does not match/);
    expect(msgs).toMatch(/missing summary/);
  });

  it('reports invalid escapes and a wrong line as errors without --fix, and repairs both with --fix', () => {
    const { root, cqa } = makeRepo();
    const path = join(cqa, 'units', 'unit-001.findings.json');
    // bare \w inside a string (invalid JSON) plus a finding anchored at line 99
    const raw = JSON.stringify({ unitId: 'unit-001', summary: 's', findings: [finding({ line: 99 })] }).replace('"f"', '"use /^[\\w-]+$/"');
    writeFileSync(path, raw);

    const before = validateRepo(root, ['units'], false);
    expect(before.issues.some((i) => i.level === 'error' && /bare backslash/.test(i.message))).toBe(true);
    expect(before.issues.some((i) => i.level === 'error' && /past the end/.test(i.message) && /--fix/.test(i.message))).toBe(true);

    const fixed = validateRepo(root, ['units'], true);
    expect(fixed.fixed.join(' ')).toMatch(/line 99 -> 3/);
    expect(fixed.fixed.join(' ')).toMatch(/backslash/);
    expect(fixed.issues.filter((i) => i.level === 'error')).toEqual([]);

    const after = JSON.parse(readFileSync(path, 'utf8'));
    expect(after.findings[0].line).toBe(3);
    expect(after.findings[0].suggestedFix).toBe('use /^[\\w-]+$/');
    expect(validateRepo(root, ['units'], false).issues.filter((i) => i.level === 'error')).toEqual([]);
  });

  it('flags a per-file batch that skipped a file in its reviewed list', () => {
    const { root, cqa } = makeRepo();
    writeFileSync(join(cqa, 'files', 'files-001.findings.json'), JSON.stringify({ batchId: 'files-001', reviewed: ['src/a.js'], findings: [] }));
    const errs = validateRepo(root, ['files'], false).issues.filter((i) => i.level === 'error');
    expect(errs.map((e) => e.message).join(' ')).toMatch(/src\/b\.js/);
  });

  it('flags unreviewed reconciliation groups when groupsReviewed is present', () => {
    const { root, cqa } = makeRepo();
    writeFileSync(join(cqa, 'reconciliation-input.json'), JSON.stringify({ targetGroups: [{ file: 'src/a.js' }, { file: 'src/b.js' }] }));
    writeFileSync(join(cqa, 'reconciliation.json'), JSON.stringify({ groupsReviewed: ['src/a.js'], findings: [] }));
    const errs = validateRepo(root, ['reconciliation'], false).issues.filter((i) => i.level === 'error');
    expect(errs.map((e) => e.message).join(' ')).toMatch(/1 target group/);
  });
});
