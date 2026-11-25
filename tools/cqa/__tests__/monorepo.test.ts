import { aggregateDependencyDrift, aggregateFleetPosture, excludeNestedWorkspaces } from '../monorepo';
import type { Candidate } from '../types';

describe('excludeNestedWorkspaces', () => {
  const cfg = { skip: [{ pattern: /node_modules\//, reason: 'dependency' }] };

  it('adds a skip pattern for a nested workspace root so its files are not double-scanned by the parent', () => {
    const scoped = excludeNestedWorkspaces(cfg, 'C:/repo/hotel-api/cdk', [
      'C:/repo/hotel-api/cdk',
      'C:/repo/hotel-api/cdk/lambdas/hotelProcessor',
      'C:/repo/reservation-api/cdk',
    ]);

    expect(scoped.skip).toHaveLength(2);
    const nested = scoped.skip[1];
    expect(nested.pattern.test('lambdas/hotelProcessor/services/HotelService.ts')).toBe(true);
    expect(nested.pattern.test('lambdas/hotelProcessor/')).toBe(true);
    // Unrelated sibling directories must not be caught by the same pattern.
    expect(nested.pattern.test('lambdas/hotelIndexer/services/TypeaheadIndexer.ts')).toBe(false);
  });

  it('does not add a skip pattern for a sibling or ancestor workspace', () => {
    const scoped = excludeNestedWorkspaces(cfg, 'C:/repo/hotel-api/cdk', ['C:/repo/hotel-api/cdk', 'C:/repo/reservation-api/cdk', 'C:/repo']);

    expect(scoped.skip).toHaveLength(1); // only the original node_modules pattern, nothing added
  });

  it('returns the same config unchanged when there are no nested workspaces', () => {
    const scoped = excludeNestedWorkspaces(cfg, 'C:/repo/ssm-params', ['C:/repo/ssm-params']);

    expect(scoped).toBe(cfg);
  });
});

describe('aggregateDependencyDrift', () => {
  it('reports a package at genuinely different versions across workspaces', () => {
    const drift = aggregateDependencyDrift([
      { workspace: 'hotel-api/cdk', versions: { 'aws-cdk-lib': '2.150.0' } },
      { workspace: 'reservation-api/cdk', versions: { 'aws-cdk-lib': '2.98.0' } },
    ]);

    expect(drift).toHaveLength(1);
    expect(drift[0].package).toBe('aws-cdk-lib');
    expect(drift[0].versions.map((v) => v.version).sort()).toEqual(['2.150.0', '2.98.0']);
  });

  it('does not report a package pinned to the same version everywhere', () => {
    const drift = aggregateDependencyDrift([
      { workspace: 'a', versions: { typescript: '5.8.2' } },
      { workspace: 'b', versions: { typescript: '5.8.2' } },
    ]);

    expect(drift).toEqual([]);
  });

  it('does not report a package only detected in one workspace', () => {
    const drift = aggregateDependencyDrift([
      { workspace: 'a', versions: { 'aws-lambda': '1.0.7' } },
      { workspace: 'b', versions: {} },
    ]);

    expect(drift).toEqual([]);
  });

  it('ignores "unknown" version entries', () => {
    const drift = aggregateDependencyDrift([
      { workspace: 'a', versions: { 'aws-cdk-lib': 'unknown' } },
      { workspace: 'b', versions: { 'aws-cdk-lib': 'unknown' } },
    ]);

    expect(drift).toEqual([]);
  });
});

describe('aggregateFleetPosture', () => {
  function candidate(dimension: Candidate['dimension']): Candidate {
    return {
      id: 'x',
      ruleId: 'x',
      category: 'x',
      dimension,
      severity: 'Medium',
      source: 'pattern',
      collector: 'regex',
      occurrences: 1,
      evidence: [],
      description: 'd',
      suggestedFix: 'f',
    };
  }

  it('counts candidates per dimension per workspace', () => {
    const posture = aggregateFleetPosture([
      { workspace: 'a', candidates: [candidate('Security'), candidate('Security'), candidate('Maintainability')] },
    ]);

    expect(posture[0].candidatesByDimension).toEqual({ Security: 2, Maintainability: 1 });
  });

  it('carries test-coverage data through unmodified when present', () => {
    const posture = aggregateFleetPosture([{ workspace: 'a', candidates: [], testCoverage: { ran: true, overallPct: 42.5 } }]);

    expect(posture[0].testCoverage).toEqual({ ran: true, overallPct: 42.5 });
  });

  it('leaves testCoverage undefined when the workspace never ran it', () => {
    const posture = aggregateFleetPosture([{ workspace: 'a', candidates: [] }]);

    expect(posture[0].testCoverage).toBeUndefined();
  });
});

describe('countReviewedFiles', () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const { countReviewedFiles } = require('../monorepo');

  it('returns 0 when no per-file review has run', () => {
    const root = mkdtempSync(join(tmpdir(), 'cqa-ws-'));
    try {
      expect(countReviewedFiles(root)).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('counts distinct files across batches and ignores unreadable/foreign files', () => {
    const root = mkdtempSync(join(tmpdir(), 'cqa-ws-'));
    try {
      const dir = join(root, '.claude', 'cqa', 'files');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'files-001.findings.json'), JSON.stringify({ reviewed: ['a.ts', 'b.ts'], findings: [] }));
      writeFileSync(join(dir, 'files-002.findings.json'), JSON.stringify({ reviewed: ['b.ts', 'c.ts'], findings: [] }));
      writeFileSync(join(dir, 'files-003.findings.json'), '{not json');
      writeFileSync(join(dir, 'notes.txt'), 'x');
      expect(countReviewedFiles(root)).toBe(3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('buildGenericManifest', () => {
  const { buildGenericManifest } = require('../monorepo');
  const { buildFileBatches } = require('../prepare-file-review');
  const coverage = { totalFiles: 3, sourceFiles: 3, excludedFiles: 0, excludedByReason: {}, reviewedPct: 100, notMeasured: [] };

  it('produces a single all-files unit that prepare-file-review can batch', () => {
    const files = Array.from({ length: 10 }, (_, i) => ({ path: `s${i}.ts`, text: 'x'.repeat(40) }));
    const m = buildGenericManifest(files, coverage, '2026-01-01T00:00:00.000Z');

    expect(m.stack).toBe('generic');
    expect(m.workUnits).toHaveLength(1);
    expect(m.workUnits[0].files).toHaveLength(10);
    expect(m.workUnits[0].approxTokens).toBe(100);
    expect(buildFileBatches(m)).toHaveLength(2); // 8 + 2
  });
});

describe('readFileReviewFindings', () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const { readFileReviewFindings } = require('../monorepo');

  it('returns [] with no review output, and tags findings with the workspace id, skipping malformed ones', () => {
    const root = mkdtempSync(join(tmpdir(), 'cqa-ws-'));
    try {
      expect(readFileReviewFindings(root, 'ws')).toEqual([]);
      const dir = join(root, '.claude', 'cqa', 'files');
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'files-001.findings.json'),
        JSON.stringify({ reviewed: ['a.ts'], findings: [{ file: 'a.ts', line: 3, severity: 'High', description: 'bad' }, { line: 1 }] })
      );
      const out = readFileReviewFindings(root, 'ws');
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ workspace: 'ws', file: 'a.ts', line: 3, severity: 'High' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
