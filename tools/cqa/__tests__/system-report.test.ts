import { renderSystemReport } from '../system-report';
import type { MonorepoManifest } from '../monorepo';

function baseManifest(overrides: Partial<MonorepoManifest> = {}): MonorepoManifest {
  return {
    generatedAt: '2026-01-01T00:00:00.000Z',
    repoRoot: 'C:/lhw/DotcomV2-AppSync',
    workspaces: [
      { workspace: 'hotel-api/cdk', root: 'C:/repo/hotel-api/cdk', adapterId: 'aws-lambda-cdk', sourceFiles: 40, workUnits: 3, candidates: 5 },
      { workspace: 'sitecore-to-contentful', root: 'C:/repo/sitecore-to-contentful', adapterId: null, reason: 'no stack adapter matched', sourceFiles: 8 },
    ],
    duplication: [],
    crossService: [],
    dependencyDrift: [],
    fleetPosture: [],
    ...overrides,
  };
}

describe('renderSystemReport', () => {
  it('renders the workspace table with a report link for matched workspaces and a reason for unmatched ones', () => {
    const html = renderSystemReport(baseManifest());

    expect(html).toContain('<html');
    expect(html).toContain('hotel-api/cdk');
    expect(html).toContain('../../hotel-api/cdk/.claude/cqa/report.html');
    expect(html).toContain('sitecore-to-contentful');
    expect(html).toContain('no stack adapter matched');
    expect(html).toContain('mechanical scan only');
  });

  it('shows per-file review coverage: reviewed/planned, incomplete flag, and not-reviewed for unmatched', () => {
    const m = baseManifest();
    m.workspaces[0] = { ...m.workspaces[0], fileReviewFiles: 40, fileReviewBatches: 5, fileReviewReviewed: 32 };
    const html = renderSystemReport(m);

    expect(html).toContain('32 / 40 (incomplete)');
    expect(html).toContain('0 / 8 (not reviewed)');

    m.workspaces[0].fileReviewReviewed = 40;
    const complete = renderSystemReport(m);
    expect(complete).toContain('40 / 40');
    expect(complete).not.toContain('(incomplete)');
  });

  it('shows the review depth of each workspace so a light one is not mistaken for a fully reviewed one', () => {
    const m = baseManifest();
    m.workspaces[0] = { ...m.workspaces[0], depthTier: 'light' };
    const html = renderSystemReport(m);
    expect(html).toContain('<th>Review depth</th>');
    expect(html).toContain('no reconciliation, holistic or refutation');
    expect(html).toContain('per-file only'); // the adapter-less workspace
    m.workspaces[0].depthTier = 'full';
    expect(renderSystemReport(m)).not.toContain('no reconciliation, holistic or refutation');
  });

  it('lists unjudged per-file findings for adapter-less workspaces, most severe first, and says they are unjudged', () => {
    const m = baseManifest();
    m.workspaces[1] = { ...m.workspaces[1], fileReviewFiles: 8, fileReviewBatches: 1, fileReviewReviewed: 8 };
    const html = renderSystemReport(m, undefined, [
      { workspace: 'sitecore-to-contentful', file: 'a.ts', line: 3, severity: 'Low', description: 'minor thing' },
      { workspace: 'sitecore-to-contentful', file: 'b.ts', line: 9, severity: 'High', description: 'swallowed error' },
    ]);

    expect(html).toContain('Workspaces without an adapter');
    expect(html).toContain('NOT put through judgment');
    expect(html.indexOf('swallowed error')).toBeLessThan(html.indexOf('minor thing'));
    expect(html).toContain('8 / 8');
  });

  it('omits the adapter-less section when every workspace matched', () => {
    const m = baseManifest({ workspaces: [baseManifest().workspaces[0]] });
    expect(renderSystemReport(m)).not.toContain('Workspaces without an adapter');
  });

  it('shows a fallback notice instead of a narrative when no system-holistic.json exists yet', () => {
    const html = renderSystemReport(baseManifest());

    expect(html).toContain('AI synthesis has not run yet');
  });

  it('renders the executive summary and findings when holistic data is supplied', () => {
    const html = renderSystemReport(baseManifest(), {
      overallNarrative: 'The fleet is mostly clean with one real duplication cluster.',
      duplicationFindings: [
        {
          title: 'Shared SSM-fetch logic',
          assessment: 'Both lambdas re-implement the same parameter decryption.',
          workspacesInvolved: ['hotel-api/cdk/lambdas/getCurrency', 'profile-api/cdk/lambdas/getAgentProfile'],
          recommendedAction: 'Extract to a shared internal package.',
        },
      ],
      communicationTopology: { narrative: 'Hotel-api is a hub with 4 outbound edges.', hubs: ['hotel-api/cdk'], risks: [] },
      dependencyDriftFindings: [{ package: 'aws-cdk-lib', assessment: 'Minor patch drift, low risk.' }],
      observations: [{ title: 'Consistent error handling', assessment: 'Every lambda wraps handlers in try/catch.', weight: 'Low' }],
    });

    expect(html).toContain('The fleet is mostly clean with one real duplication cluster.');
    expect(html).toContain('Shared SSM-fetch logic');
    expect(html).toContain('Extract to a shared internal package.');
    expect(html).toContain('Hotel-api is a hub with 4 outbound edges.');
    expect(html).toContain('Minor patch drift, low risk.');
    expect(html).toContain('Consistent error handling');
    expect(html).not.toContain('AI synthesis has not run yet');
  });

  it('renders duplication, cross-service, and dependency-drift tables from the deterministic manifest', () => {
    const html = renderSystemReport(
      baseManifest({
        duplication: [
          {
            lines: 12,
            locations: [
              { workspace: 'a', file: 'index.ts', startLine: 1, endLine: 12 },
              { workspace: 'b', file: 'index.ts', startLine: 5, endLine: 16 },
            ],
          },
        ],
        crossService: [
          { mechanism: 'cdk-cross-stack-reference', fromWorkspace: 'a', toWorkspace: 'b', detail: 'SharedExport', evidence: [] },
        ],
        dependencyDrift: [{ package: 'aws-cdk-lib', versions: [{ version: '2.150.0', workspaces: ['a'] }, { version: '2.98.0', workspaces: ['b'] }] }],
        fleetPosture: [{ workspace: 'a', candidatesByDimension: { Security: 2 }, testCoverage: { ran: true, overallPct: 55 } }],
      })
    );

    expect(html).toContain('cdk-cross-stack-reference');
    expect(html).toContain('SharedExport');
    expect(html).toContain('aws-cdk-lib');
    expect(html).toContain('2.150.0');
    expect(html).toContain('2.98.0');
    expect(html).toContain('55.0%');
  });

  it('shows an empty-state message rather than a blank table when there is nothing to report', () => {
    const html = renderSystemReport(baseManifest());

    expect(html).toContain('No duplicate blocks found across the fleet.');
    expect(html).toContain('No cross-service coupling candidates found.');
    expect(html).toContain('No dependency version drift detected');
  });
});

describe('renderSystemReport duplication clusters', () => {
  it('renders clusters (cross-workspace section first) instead of raw pairs when the manifest has them', () => {
    const m = baseManifest({
      duplication: [{ lines: 100, locations: [{ workspace: 'a', file: 'P.ts', startLine: 1, endLine: 100 }, { workspace: 'b', file: 'P.ts', startLine: 1, endLine: 100 }] }],
      duplicationClusters: [
        { lines: 100, occurrences: 3, scope: 'cross-workspace', workspaces: ['a', 'b', 'c'], duplicatedLines: 200, locations: [
          { workspace: 'a', file: 'P.ts', startLine: 1, endLine: 100 },
          { workspace: 'b', file: 'P.ts', startLine: 1, endLine: 100 },
          { workspace: 'c', file: 'P.ts', startLine: 1, endLine: 100 },
        ] },
      ],
      duplicationSummary: { rawBlocks: 3, minLines: 15, clusters: 1, crossWorkspaceClusters: 1, withinWorkspaceClusters: 0, duplicatedLines: 200 },
    });
    const html = renderSystemReport(m);

    expect(html).toContain('Duplicate clusters');
    expect(html).toContain('Across workspaces (1)');
    expect(html).toContain('c/P.ts:1-100');
    expect(html).toContain('from 3 raw pairwise blocks');
  });
});
