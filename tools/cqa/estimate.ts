import { LIGHT_MAX_UNITS } from './depth';

// Phase B cost estimate, priced from the Phase A manifest before any AI spend.
// Replaces "ask the user for a number" with an actual figure to show them.
//
// Every constant below was MEASURED on one real run: the 33-workspace
// AppSync/Lambda/CDK fleet DotcomV2-AppSync (543 files, 67 work units, 28
// matched workspaces), run end to end with Claude Sonnet subagents:
//
//   stage                     tokens      per
//   per-file review           8.19M       ~15.1k tokens per file (86 batches of 8)
//   discovery                 6.34M       ~94.6k tokens per work unit (67 units)
//   static judgment           0.72M       ~2.5k per candidate (289)
//   discovery-judgment        3.2M        ~3.0k per AI-found finding (~1,075)
//   reconciliation            1.25M       ~10.5k per target group (~119; ~2.6 per work unit)
//   holistic                  0.66M       ~73k per full-depth workspace (9)
//   refutation                0.53M       ~66k per full-depth workspace (8)
//   fleet synthesis           0.11M
//   total                     21.5M tokens (~$77 at $3.6/MTok blended)
//
// They are in-sample for that fleet, so the estimate is a planning figure, not a
// quote: code that is denser, in a stack with longer files, or with more findings
// per file will cost more. The range is deliberately wide for that reason.

export const MEASURED = {
  fileReviewTokensPerFile: 15_000,
  discoveryTokensPerUnit: 94_000,
  judgmentTokensPerCandidate: 2_500,
  discoveryJudgmentTokensPerFinding: 3_000,
  findingsPerMatchedFile: 2.1, // AI-found findings (per-file + per-unit) per reviewed file, adapter-matched
  findingsPerGenericFile: 1.5, // adapter-less workspaces, per-file pass only
  reconciliationGroupsPerUnit: 2.6, // target groups per work unit in a full-depth workspace
  reconciliationTokensPerGroup: 10_500,
  holisticTokensPerWorkspace: 73_000,
  refuteTokensPerWorkspace: 66_000,
  fleetSynthesisTokens: 112_000,
} as const;

export const USD_PER_MTOK = 3.6;
export const LOW_FACTOR = 0.7;
export const HIGH_FACTOR = 1.4;

export interface EstimateWorkspace {
  workspace?: string;
  adapterId: string | null;
  workUnits?: number;
  candidates?: number;
  fileReviewFiles?: number;
  sourceFiles?: number;
}

export interface StageEstimate {
  stage: string;
  tokens: number;
  basis: string;
}

export interface FleetEstimate {
  stages: StageEstimate[];
  totalTokens: number;
  usd: { low: number; central: number; high: number };
  fullDepth: number;
  lightDepth: number;
  notes: string[];
}

export function estimateFleet(workspaces: EstimateWorkspace[]): FleetEstimate {
  const matched = workspaces.filter((w) => w.adapterId);
  const generic = workspaces.filter((w) => !w.adapterId);
  const files = (w: EstimateWorkspace) => w.fileReviewFiles ?? w.sourceFiles ?? 0;
  const full = matched.filter((w) => (w.workUnits ?? 0) > LIGHT_MAX_UNITS);

  const totalFiles = workspaces.reduce((n, w) => n + files(w), 0);
  const units = matched.reduce((n, w) => n + (w.workUnits ?? 0), 0);
  const candidates = matched.reduce((n, w) => n + (w.candidates ?? 0), 0);
  const findings = Math.round(matched.reduce((n, w) => n + files(w), 0) * MEASURED.findingsPerMatchedFile + generic.reduce((n, w) => n + files(w), 0) * MEASURED.findingsPerGenericFile);
  const groups = Math.round(full.reduce((n, w) => n + (w.workUnits ?? 0), 0) * MEASURED.reconciliationGroupsPerUnit);

  const stages: StageEstimate[] = [
    { stage: 'per-file review', tokens: totalFiles * MEASURED.fileReviewTokensPerFile, basis: `${totalFiles} files` },
    { stage: 'discovery', tokens: units * MEASURED.discoveryTokensPerUnit, basis: `${units} work units` },
    { stage: 'static judgment', tokens: candidates * MEASURED.judgmentTokensPerCandidate, basis: `${candidates} candidates` },
    { stage: 'discovery-judgment', tokens: findings * MEASURED.discoveryJudgmentTokensPerFinding, basis: `~${findings} AI-found findings` },
    { stage: 'reconciliation', tokens: groups * MEASURED.reconciliationTokensPerGroup, basis: `~${groups} target groups in ${full.length} full-depth workspace(s)` },
    { stage: 'holistic', tokens: full.length * MEASURED.holisticTokensPerWorkspace, basis: `${full.length} full-depth workspace(s)` },
    { stage: 'refutation', tokens: full.length * MEASURED.refuteTokensPerWorkspace, basis: `${full.length} full-depth workspace(s)` },
    { stage: 'fleet synthesis', tokens: workspaces.length > 1 ? MEASURED.fleetSynthesisTokens : 0, basis: 'one pass' },
  ];
  const totalTokens = stages.reduce((n, s) => n + s.tokens, 0);
  const usd = (f: number) => +((totalTokens * f * USD_PER_MTOK) / 1e6).toFixed(2);
  return {
    stages,
    totalTokens,
    usd: { low: usd(LOW_FACTOR), central: usd(1), high: usd(HIGH_FACTOR) },
    fullDepth: full.length,
    lightDepth: matched.length - full.length,
    notes: [
      'Constants were measured on one 33-workspace AppSync/Lambda/CDK fleet (21.5M tokens, about $77); treat this as a planning figure, not a quote.',
      'Counts of findings and reconciliation groups are extrapolated from file and unit counts, because they are only known after the AI passes run.',
      'Orchestrator tokens are not included.',
    ],
  };
}

const fmt = (n: number) => n.toLocaleString('en-US');

export function renderEstimate(e: FleetEstimate): string {
  const lines = ['| stage | est. tokens | basis |', '|---|---|---|'];
  for (const s of e.stages) lines.push(`| ${s.stage} | ${fmt(Math.round(s.tokens))} | ${s.basis} |`);
  lines.push('');
  lines.push(`Estimated Phase B total: ${fmt(Math.round(e.totalTokens))} tokens, about $${e.usd.central} (range $${e.usd.low}–$${e.usd.high}) at $${USD_PER_MTOK}/MTok blended.`);
  lines.push(`${e.fullDepth} full-depth and ${e.lightDepth} light-depth workspace(s).`);
  for (const n of e.notes) lines.push(`- ${n}`);
  return lines.join('\n');
}

export function estimateOneLine(e: FleetEstimate): string {
  return `Phase B estimate: ~${(e.totalTokens / 1e6).toFixed(1)}M tokens, about $${e.usd.central} (range $${e.usd.low}–$${e.usd.high}); run \`fleet.ts <repo> estimate\` for the breakdown`;
}
