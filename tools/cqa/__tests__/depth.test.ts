import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { depthSummary, LIGHT_MAX_UNITS, planDepth, readDepth, skippedStages, stageRuns, writeDepth } from '../depth';
import { attribute, buildCostJson, rollup, stageBreakdown } from '../cost-ledger';
import { renderReport } from '../report';
import { isFilesOnlyWorkspace } from '../merge-discovery';
import { mkdirSync, writeFileSync } from 'node:fs';

describe('planDepth', () => {
  it('judges discovery findings at every size: only the multi-unit stages are conditional', () => {
    const light = planDepth(1);
    expect(light.tier).toBe('light');
    expect(stageRuns(light, 'discovery-judgment')).toBe(true); // the old rule skipped this and skewed grades
    expect(stageRuns(light, 'judgment')).toBe(true);
    expect(skippedStages(light).map((s) => s.stage)).toEqual(['reconciliation', 'holistic', 'refutation']);
  });

  it('treats up to the threshold as light and more as full', () => {
    expect(planDepth(LIGHT_MAX_UNITS).tier).toBe('light');
    expect(planDepth(LIGHT_MAX_UNITS + 1).tier).toBe('full');
    expect(skippedStages(planDepth(LIGHT_MAX_UNITS + 1))).toEqual([]);
  });

  it('gives a reason for each skipped stage', () => {
    for (const s of skippedStages(planDepth(2))) expect(s.reason).toMatch(/2 work units/);
    expect(planDepth(1).stages.holistic.reason).toMatch(/1 work unit /);
  });

  it('says what was and was not run', () => {
    expect(depthSummary(planDepth(1))).toMatch(/findings were judged/);
    expect(depthSummary(planDepth(1))).toMatch(/reconciliation, holistic, refutation were skipped/);
    expect(depthSummary(planDepth(9))).toMatch(/every stage ran/);
  });

  it('round-trips through depth.json and ignores a malformed file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cqa-depth-'));
    expect(readDepth(dir)).toBeUndefined();
    writeDepth(dir, planDepth(2));
    expect(readDepth(dir)?.tier).toBe('light');
    writeFileSync(join(dir, 'depth.json'), '{nope');
    expect(readDepth(dir)).toBeUndefined();
  });
});

describe('cost ledger', () => {
  it('attributes tokens in proportion to items and sums exactly', () => {
    const s = attribute(
      [
        { workspace: 'a', count: 37 },
        { workspace: 'b', count: 8 },
      ],
      100001
    );
    expect(s.a + s.b).toBe(100001);
    expect(s.a).toBeGreaterThan(s.b * 4);
  });
  it('handles a single part, zero counts, and zero tokens', () => {
    expect(attribute([{ workspace: 'a', count: 5 }], 10)).toEqual({ a: 10 });
    expect(attribute([{ workspace: 'a', count: 0 }, { workspace: 'b', count: 0 }], 10)).toEqual({ a: 10 });
    expect(attribute([{ workspace: 'a', count: 5 }], 0)).toEqual({});
  });
  it('rolls up by stage and workspace', () => {
    const r = rollup([
      { stage: 'x', workspace: 'a', tokens: 10, at: '' },
      { stage: 'y', workspace: 'a', tokens: 5, at: '' },
      { stage: 'x', workspace: 'b', tokens: 1, at: '' },
    ]);
    expect(r.total).toBe(16);
    expect(r.byStage).toEqual({ x: 11, y: 5 });
    expect(r.byWorkspace.a).toEqual({ total: 15, byStage: { x: 10, y: 5 } });
    expect(stageBreakdown(r.byStage)).toBe('x 11, y 5');
  });
  it('builds the cost.json shape report.ts reads', () => {
    const c = buildCostJson({ tokens: 1_000_000, byStage: { a: 1 }, scope: 'scope', caveat: 'cav' });
    expect(c.costEstimateUsd.central).toBe(3.6);
    expect(c.costEstimateUsd.low).toBe(2);
    expect(c.costEstimateUsd.high).toBe(10);
    expect(c.budget.exceeded).toBe(false);
  });
});

describe('files-only merge for adapter-less workspaces', () => {
  it('recognises a generic workspace that has per-file findings but no units', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cqa-gen-'));
    mkdirSync(join(dir, 'files'));
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ stack: 'generic' }));
    expect(isFilesOnlyWorkspace(dir)).toBe(true);
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ stack: 'aws-lambda-cdk' }));
    expect(isFilesOnlyWorkspace(dir)).toBe(false);
    mkdirSync(join(dir, 'units'));
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ stack: 'generic' }));
    expect(isFilesOnlyWorkspace(dir)).toBe(false);
  });
});

describe('report review-depth section', () => {
  const base = {
    score: {
      generatedAt: '2026-01-01T00:00:00.000Z',
      overall: { grade: 'B', pointsPerKloc: 1.8, totalWeightedPoints: 90, kloc: 50 },
      byCategory: { Security: { grade: 'C', pointsPerKloc: 3, findingCount: 1 } },
      excludedFromScore: { refuted: 0, needsContext: 0 },
    },
    findings: [],
    dismissed: { refuted: [], needsContext: [] },
    executiveSummary: 'summary',
    coverage: { totalFiles: 10, sourceFiles: 8, excludedFiles: 2, excludedByReason: { 'test file': 2 }, reviewedPct: 80, notMeasured: [] },
  } as any;

  it('states a light workspace skipped stages and why', () => {
    const html = renderReport({ ...base, depth: planDepth(1) });
    expect(html).toContain('Review depth');
    expect(html).toContain('Light review.');
    expect(html).toMatch(/reconciliation/);
    expect(html).toMatch(/too few units/);
  });
  it('says every stage ran for a full workspace and omits the table', () => {
    const html = renderReport({ ...base, depth: planDepth(9) });
    expect(html).toContain('Full review.');
    expect(html).not.toContain('Stage not run');
  });
  it('omits the section when no depth was recorded', () => {
    expect(renderReport(base)).not.toContain('Review depth');
  });
});

describe('adapter-less findings in the fleet view', () => {
  const { readAdapterlessFindings } = require('../monorepo');
  const { renderSystemReport } = require('../system-report');
  const mk = () => {
    const root = mkdtempSync(join(tmpdir(), 'cqa-ad-'));
    mkdirSync(join(root, '.claude', 'cqa', 'files'), { recursive: true });
    writeFileSync(
      join(root, '.claude', 'cqa', 'files', 'files-001.findings.json'),
      JSON.stringify({ reviewed: ['a.js'], findings: [{ file: 'a.js', line: 3, severity: 'High', category: 'Swallowed error', description: 'raw' }] })
    );
    return root;
  };

  it('returns raw per-file findings flagged unjudged until judgment has run', () => {
    const out = readAdapterlessFindings(mk(), 'tools/x');
    expect(out).toHaveLength(1);
    expect(out[0].judged).toBe(false);
  });

  it('prefers the judged result once discovery-judgment has run, dropping false positives', () => {
    const root = mk();
    writeFileSync(
      join(root, '.claude', 'cqa', 'discovery-findings.judged.json'),
      JSON.stringify({
        confirmed: [{ severity: 'Medium', dimension: 'Reliability', category: 'Swallowed error', description: 'checked', evidence: [{ file: 'a.js', line: 3, snippet: 'x' }] }],
        needsContext: [{ severity: 'Low', category: 'Orphan', description: 'unclear', evidence: [{ file: 'b.js', line: 1, snippet: 'y' }] }],
      })
    );
    const out = readAdapterlessFindings(root, 'tools/x');
    expect(out.map((f: any) => f.confidence)).toEqual(['CONFIRMED', 'NEEDS_CONTEXT']);
    expect(out.every((f: any) => f.judged)).toBe(true);
    expect(out[0].description).toBe('checked'); // the judged text, not the raw per-file text
  });

  it('tells the reader which kind of finding they are looking at', () => {
    const manifest: any = {
      generatedAt: '2026-01-01T00:00:00.000Z',
      repoRoot: 'x',
      workspaces: [{ workspace: 'tools/x', root: 'x', adapterId: null, sourceFiles: 1 }],
      duplication: [],
      crossService: [],
      dependencyDrift: [],
      fleetPosture: [],
    };
    const f = { workspace: 'tools/x', file: 'a.js', line: 3, severity: 'High', category: 'c', description: 'd' };
    expect(renderSystemReport(manifest, undefined, [{ ...f, judged: true }])).toMatch(/discovery-judgment: each finding was re-checked/);
    expect(renderSystemReport(manifest, undefined, [{ ...f, judged: false }])).toMatch(/NOT put through judgment/);
    expect(renderSystemReport(manifest, undefined, [{ ...f, judged: true }, { ...f, judged: false }])).toMatch(/1 of 2 findings went through discovery-judgment/);
  });
});

describe('skipped collectors are listed under "Not measured"', () => {
  const { skippedCollectorNotes } = require('../report');
  it('says a missing ESLint config is a gap, not a clean lint', () => {
    const notes = skippedCollectorNotes([
      { id: 'eslint', ran: false, note: "did not run: Oops! Something went wrong! :(\n\nESLint: 10.15.0\n\nESLint couldn't find an eslint.config.* file." },
      { id: 'npm-audit', ran: true },
      { id: 'regex', ran: false, note: 'ignored: not a labelled collector' },
    ]);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/ESLint static analysis/);
    expect(notes[0]).toMatch(/no ESLint configuration file/);
    expect(notes[0]).toMatch(/not a clean lint result/);
    expect(notes[0]).not.toMatch(/Oops/);
  });
  it('keeps the first line of any other failure, and still reports npm audit', () => {
    const notes = skippedCollectorNotes([{ id: 'npm-audit', ran: false, note: 'did not run: registry unreachable\nstack...' }]);
    expect(notes).toEqual(['Dependency vulnerability scan (npm audit) — registry unreachable']);
  });
  it('is empty when everything ran', () => {
    expect(skippedCollectorNotes(undefined)).toEqual([]);
    expect(skippedCollectorNotes([{ id: 'eslint', ran: true }])).toEqual([]);
  });
});

describe('Phase B cost estimate', () => {
  const { estimateFleet, renderEstimate, estimateOneLine, MEASURED } = require('../estimate');
  const ws = (over: object) => ({ adapterId: 'aws-lambda-cdk', workUnits: 1, candidates: 0, fileReviewFiles: 0, ...over });

  it('prices each stage from the measured per-item costs', () => {
    const e = estimateFleet([ws({ workUnits: 4, candidates: 10, fileReviewFiles: 20 })]);
    const by = Object.fromEntries(e.stages.map((s: any) => [s.stage, s.tokens]));
    expect(by['per-file review']).toBe(20 * MEASURED.fileReviewTokensPerFile);
    expect(by['discovery']).toBe(4 * MEASURED.discoveryTokensPerUnit);
    expect(by['static judgment']).toBe(10 * MEASURED.judgmentTokensPerCandidate);
    expect(by['holistic']).toBe(MEASURED.holisticTokensPerWorkspace); // 4 units: full depth
    expect(by['fleet synthesis']).toBe(0); // one workspace: no fleet pass
    expect(e.totalTokens).toBe(e.stages.reduce((n: number, s: any) => n + s.tokens, 0));
  });

  it('skips reconciliation, holistic and refutation for light workspaces', () => {
    const e = estimateFleet([ws({ workUnits: 1, fileReviewFiles: 5 }), ws({ workUnits: 2, fileReviewFiles: 5 })]);
    const by = Object.fromEntries(e.stages.map((s: any) => [s.stage, s.tokens]));
    expect(by['reconciliation'] + by['holistic'] + by['refutation']).toBe(0);
    expect(e.lightDepth).toBe(2);
    expect(e.fullDepth).toBe(0);
  });

  it('includes adapter-less workspaces in file review and finding judgment, not in discovery', () => {
    const e = estimateFleet([ws({ workUnits: 3, fileReviewFiles: 10 }), { adapterId: null, fileReviewFiles: 20 }]);
    const by = Object.fromEntries(e.stages.map((s: any) => [s.stage, s.tokens]));
    expect(by['per-file review']).toBe(30 * MEASURED.fileReviewTokensPerFile);
    expect(by['discovery']).toBe(3 * MEASURED.discoveryTokensPerUnit);
    const findings = Math.round(10 * MEASURED.findingsPerMatchedFile + 20 * MEASURED.findingsPerGenericFile);
    expect(by['discovery-judgment']).toBe(findings * MEASURED.discoveryJudgmentTokensPerFinding);
  });

  it('gives a wide range around the central figure and says what it is based on', () => {
    const e = estimateFleet([ws({ workUnits: 3, candidates: 5, fileReviewFiles: 40 })]);
    expect(e.usd.low).toBeLessThan(e.usd.central);
    expect(e.usd.high).toBeGreaterThan(e.usd.central);
    expect(e.usd.central).toBeCloseTo((e.totalTokens * 3.6) / 1e6, 1);
    expect(renderEstimate(e)).toMatch(/planning figure, not a quote/);
    expect(estimateOneLine(e)).toMatch(/Phase B estimate: ~\d+\.\dM tokens/);
  });

  it('handles an empty fleet', () => {
    expect(estimateFleet([]).totalTokens).toBe(0);
  });
});
