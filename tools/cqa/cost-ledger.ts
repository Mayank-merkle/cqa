import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Per-workspace, per-stage token ledger. status.ts keeps one running total for
// the budget cap, which is enough for a single package but says nothing about
// where a fleet run's money went. In monorepo mode a subagent often reviews
// several workspaces in one dispatch, so tokens are attributed across the
// workspaces it covered in proportion to the items it handled there (an
// approximation, and the rolled-up cost.json says so).

export const BLENDED_USD_PER_MTOK = 3.6;

export interface LedgerEntry {
  stage: string;
  workspace: string; // '(fleet)' for work that belongs to no single workspace
  tokens: number;
  task?: string; // fleet task id when the tokens came from a packed dispatch
  at: string;
}

export const FLEET = '(fleet)';

export function ledgerPath(root: string): string {
  return join(root, '.claude', 'cqa', 'cost-ledger.json');
}

export function readLedger(root: string): LedgerEntry[] {
  try {
    if (!existsSync(ledgerPath(root))) return [];
    const j = JSON.parse(readFileSync(ledgerPath(root), 'utf8'));
    return Array.isArray(j) ? j : [];
  } catch {
    return [];
  }
}

export function appendLedger(root: string, entries: LedgerEntry[]): void {
  mkdirSync(join(root, '.claude', 'cqa'), { recursive: true });
  writeFileSync(ledgerPath(root), JSON.stringify([...readLedger(root), ...entries], null, 2));
}

// True when tokens for this stage/task were already recorded; recording a
// dispatch twice silently double-counts, so callers refuse unless forced.
export function alreadyRecorded(ledger: LedgerEntry[], stage: string, task: string): boolean {
  return ledger.some((e) => e.stage === stage && e.task === task);
}

// Split `tokens` across parts in proportion to their item counts. The shares are
// integers that sum to exactly `tokens` (the remainder goes to the largest part).
export function attribute(parts: { workspace: string; count: number }[], tokens: number): Record<string, number> {
  const out: Record<string, number> = {};
  const total = parts.reduce((n, p) => n + Math.max(0, p.count), 0);
  if (!parts.length || tokens <= 0) return out;
  if (total <= 0) {
    out[parts[0].workspace] = tokens;
    return out;
  }
  let assigned = 0;
  for (const p of parts) {
    const share = Math.floor((tokens * Math.max(0, p.count)) / total);
    out[p.workspace] = (out[p.workspace] ?? 0) + share;
    assigned += share;
  }
  const largest = [...parts].sort((a, b) => b.count - a.count)[0].workspace;
  out[largest] += tokens - assigned;
  return out;
}

export interface Rollup {
  total: number;
  byStage: Record<string, number>;
  byWorkspace: Record<string, { total: number; byStage: Record<string, number> }>;
}

export function rollup(entries: LedgerEntry[]): Rollup {
  const r: Rollup = { total: 0, byStage: {}, byWorkspace: {} };
  for (const e of entries) {
    r.total += e.tokens;
    r.byStage[e.stage] = (r.byStage[e.stage] ?? 0) + e.tokens;
    const w = (r.byWorkspace[e.workspace] ??= { total: 0, byStage: {} });
    w.total += e.tokens;
    w.byStage[e.stage] = (w.byStage[e.stage] ?? 0) + e.tokens;
  }
  return r;
}

const fmt = (n: number) => n.toLocaleString('en-US');

export function stageBreakdown(byStage: Record<string, number>): string {
  const parts = Object.entries(byStage)
    .sort((a, b) => b[1] - a[1])
    .map(([s, n]) => `${s} ${fmt(n)}`);
  return parts.join(', ');
}

// cost.json in the shape report.ts renders (see run-cqa.md Step 10).
export function buildCostJson(opts: {
  tokens: number;
  byStage: Record<string, number>;
  scope: string; // what this file covers, for the description
  capUsd?: number;
  caveat: string;
  now?: Date;
}) {
  const t = opts.tokens;
  return {
    generatedAt: (opts.now ?? new Date()).toISOString(),
    model: 'claude-sonnet-5-5',
    pricing: {
      inputPerMTok: 2,
      outputPerMTok: 10,
      assumedBlendedPerMTok: BLENDED_USD_PER_MTOK,
      assumptionNote: 'Blended rate assumes a read-heavy ~80% input / 20% output split; the actual split per call is not recorded.',
    },
    measured: { tokens: t, description: `${opts.scope}. By stage: ${stageBreakdown(opts.byStage) || 'none recorded'}.` },
    estimatedNested: { tokens: 0, description: 'No nested dispatch occurred: every subagent reported its tokens directly.', breakdown: [] as unknown[] },
    totalEstimateTokens: t,
    costEstimateUsd: {
      low: +((t * 2) / 1e6).toFixed(2),
      central: +((t * BLENDED_USD_PER_MTOK) / 1e6).toFixed(2),
      high: +((t * 10) / 1e6).toFixed(2),
    },
    caveat: opts.caveat,
    budget: { capUsd: opts.capUsd ?? 100, exceeded: false },
  };
}
