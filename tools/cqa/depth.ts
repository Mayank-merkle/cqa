import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Review depth per workspace: which pipeline stages ran and which were skipped,
// and why. The size-adaptive rule used to skip every AI judgment pass on a small
// workspace, which left its AI-found findings unjudged and unscored and made it
// grade better than a large workspace with the same kind of problems (a real
// fleet run showed B and D grades turning into E once those findings were
// judged). The rule is now narrower: every adapter-matched workspace gets
// per-file review, discovery, static judgment AND discovery-judgment; only the
// stages that need several work units to mean anything (reconciliation across
// unit boundaries, the holistic synthesis, and the refutation gate that sits on
// top of them) are skipped for a "light" workspace.
//
// The decision is written to .claude/cqa/depth.json so the workspace's own
// report.html and the fleet report can state it instead of leaving a skipped
// stage looking like an oversight.

export const LIGHT_MAX_UNITS = 2;

export const DEPTH_STAGES = [
  'file-review',
  'discovery',
  'judgment',
  'discovery-judgment',
  'reconciliation',
  'holistic',
  'refutation',
] as const;
export type DepthStage = (typeof DEPTH_STAGES)[number];

export interface StageDecision {
  run: boolean;
  reason?: string; // set when run is false
}

export interface DepthPlan {
  tier: 'full' | 'light';
  workUnits: number;
  threshold: number;
  stages: Record<DepthStage, StageDecision>;
}

// Stages that need several work units to produce anything: reconciliation
// compares units against each other, the holistic pass synthesizes across them,
// and refutation is the final gate over what those passes produced.
const MULTI_UNIT_STAGES: DepthStage[] = ['reconciliation', 'holistic', 'refutation'];

export function planDepth(workUnits: number, threshold: number = LIGHT_MAX_UNITS): DepthPlan {
  const light = workUnits <= threshold;
  const stages = {} as Record<DepthStage, StageDecision>;
  for (const s of DEPTH_STAGES) {
    stages[s] =
      light && MULTI_UNIT_STAGES.includes(s)
        ? {
            run: false,
            reason: `${workUnits} work unit${workUnits === 1 ? '' : 's'} (at most ${threshold} is "light"): too few units to reconcile across or synthesize over`,
          }
        : { run: true };
  }
  return { tier: light ? 'light' : 'full', workUnits, threshold, stages };
}

export function skippedStages(plan: DepthPlan): { stage: DepthStage; reason: string }[] {
  return DEPTH_STAGES.filter((s) => !plan.stages[s].run).map((s) => ({ stage: s, reason: plan.stages[s].reason ?? 'skipped' }));
}

export function stageRuns(plan: DepthPlan, stage: DepthStage): boolean {
  return plan.stages[stage]?.run !== false;
}

export function depthSummary(plan: DepthPlan): string {
  const skipped = skippedStages(plan);
  if (!skipped.length) return `Full-depth review: every stage ran (${plan.workUnits} work units).`;
  return `Light review (${plan.workUnits} work unit${plan.workUnits === 1 ? '' : 's'}): ${skipped.map((s) => s.stage).join(', ')} ${skipped.length === 1 ? 'was' : 'were'} skipped. Its findings were judged, but cross-unit reconciliation and the holistic and refutation passes were not run.`;
}

export function depthPath(cqaDir: string): string {
  return join(cqaDir, 'depth.json');
}

export function writeDepth(cqaDir: string, plan: DepthPlan): void {
  mkdirSync(cqaDir, { recursive: true });
  writeFileSync(depthPath(cqaDir), JSON.stringify(plan, null, 2));
}

export function readDepth(cqaDir: string): DepthPlan | undefined {
  try {
    if (!existsSync(depthPath(cqaDir))) return undefined;
    const d = JSON.parse(readFileSync(depthPath(cqaDir), 'utf8'));
    return d?.tier && d?.stages ? (d as DepthPlan) : undefined;
  } catch {
    return undefined;
  }
}
