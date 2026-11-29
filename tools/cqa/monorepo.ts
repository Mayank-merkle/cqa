import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { estimateFleet, estimateOneLine } from './estimate';
import { join, relative, sep } from 'node:path';
import { detectWorkspaces, detectVersions } from './config';
import { enumerate } from './enumerate';
import type { EnumerateConfig } from './enumerate';
import { runPipeline } from './index';
import { buildFileBatches } from './prepare-file-review';
import { findDuplicateBlocks, clusterDuplicates } from './duplication';
import type { DuplicateBlock, DuplicateCluster, DuplicationSummary, FileInput as DuplicationFileInput } from './duplication';
import { findCrossServiceEdges } from './cross-service';
import type { CrossServiceEdge, WorkspaceFileInput } from './cross-service';
import type { Candidate, Coverage, Dimension, Manifest } from './types';

// Orchestrates the fleet-level (cross-workspace) view of a monorepo:
// detects every workspace (matched or not), drives the existing
// single-workspace pipeline for the ones that matched an adapter, and runs
// duplication/cross-service detection across EVERY workspace's files —
// deliberately not scoped to adapter-matched workspaces only, since those
// two detectors need nothing from an AdapterConfig beyond "which files are
// source," and a workspace with no matching adapter (e.g. a standalone
// Contentful-migration script directory) is still real code that can
// duplicate logic with, or share config with, the rest of the fleet. It
// just doesn't get the full per-workspace AI pipeline, which genuinely
// needs entryMatchers/eslintCmd/etc. — that gap is recorded explicitly in
// its WorkspaceSummary, not silently dropped.

function workspaceId(repoRoot: string, workspaceRoot: string): string {
  const rel = relative(repoRoot, workspaceRoot).split(sep).join('/');
  return rel || '.';
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// A CDK-app-root workspace's own srcDir is '.' (config.ts's awsLambdaCdk
// adapter — these workspaces have no src/ of their own), which recursively
// walks EVERYTHING under it, including nested lambda packages that
// detectWorkspaces() also discovers as their own separate, independently-
// reviewed workspaces (e.g. `hotel-api/cdk` and `hotel-api/cdk/lambdas/
// hotelProcessor` are both real, separate entries). Without this exclusion,
// a nested lambda's files get enumerated AND reviewed twice: once under
// its own workspace identity, once again under its CDK-root parent's —
// doubling AI spend on every CDK-root workspace and corrupting
// duplication.ts's output with bogus 100%-self-duplicate blocks (the exact
// symptom that surfaced this bug during the Phase A checkpoint run against
// the real DotcomV2-AppSync repo).
export function excludeNestedWorkspaces<T extends { skip: { pattern: RegExp; reason: string }[] }>(
  cfg: T,
  workspaceRoot: string,
  allWorkspaceRoots: string[]
): T {
  const nestedSkips = allWorkspaceRoots
    .filter((r) => r !== workspaceRoot) // not itself
    .map((r) => relative(workspaceRoot, r).split(sep).join('/'))
    .filter((rel) => rel && !rel.startsWith('..')) // a true descendant, not a sibling/ancestor
    .map((rel) => ({ pattern: new RegExp(`^${escapeRegExp(rel)}/`), reason: 'nested workspace — reviewed independently' }));
  if (!nestedSkips.length) return cfg;
  return { ...cfg, skip: [...cfg.skip, ...nestedSkips] };
}

const GENERIC_FALLBACK: EnumerateConfig = {
  srcDir: '.',
  skip: [
    { pattern: /node_modules\//, reason: 'dependency' },
    { pattern: /dist\//, reason: 'build output' },
    { pattern: /build\//, reason: 'build output' },
    { pattern: /coverage\//, reason: 'test coverage output' },
    { pattern: /cdk\.out\//, reason: 'cdk synth output' },
    { pattern: /\.git\//, reason: 'vcs metadata' },
    { pattern: /\.d\.ts$/, reason: 'type declaration' },
  ],
  entryMatchers: [],
  notMeasured: ['No adapter matched this workspace — no deterministic collectors, judgment, scoring or per-workspace report; per-file AI review only (findings unjudged)'],
};

export interface WorkspaceSummary {
  workspace: string; // id, repo-relative path with forward slashes
  root: string;
  adapterId: string | null; // null = no adapter matched, see `reason`
  reason?: string;
  sourceFiles: number;
  workUnits?: number; // only set for adapter-matched workspaces
  candidates?: number; // only set for adapter-matched workspaces
  // Per-file review pass (Step 3.7) sizing: how many distinct files / subagent
  // batches it will take, so the Phase A budget checkpoint can price it before
  // any AI spend. Set for EVERY workspace — unmatched ones get a minimal
  // generic manifest (see buildGenericManifest) so the same pass can run, but
  // nothing downstream of it (judgment, scoring, a report.html).
  fileReviewFiles?: number;
  fileReviewBatches?: number;
  // Filled in by system-report.ts at render time from each workspace's
  // files/*.findings.json — files actually reviewed, to compare with the plan.
  fileReviewReviewed?: number;
  // Filled in by system-report.ts from each workspace's depth.json: whether it got
  // the full pipeline or the light one (see depth.ts).
  depthTier?: 'full' | 'light';
}

export interface DependencyDriftEntry {
  package: string;
  versions: { version: string; workspaces: string[] }[];
}

export interface FleetPostureEntry {
  workspace: string;
  candidatesByDimension: Partial<Record<Dimension, number>>;
  testCoverage?: { ran: boolean; overallPct?: number };
}

export interface MonorepoManifest {
  generatedAt: string;
  repoRoot: string;
  workspaces: WorkspaceSummary[];
  duplication: DuplicateBlock[]; // raw pairwise blocks, kept for drill-down
  // Reporting view: blocks grouped into clusters (one per duplicated region,
  // listing every place it lives), >= summary.minLines, cross-workspace first.
  duplicationClusters?: DuplicateCluster[];
  duplicationSummary?: DuplicationSummary;
  crossService: CrossServiceEdge[];
  dependencyDrift: DependencyDriftEntry[];
  fleetPosture: FleetPostureEntry[];
}

// --- pure aggregation (unit-testable without touching the filesystem) ---

export interface WorkspaceVersions {
  workspace: string;
  versions: Record<string, string>; // package -> version, 'unknown' entries ignored
}

// Only packages actually at >1 distinct real version across the fleet are
// "drift" — a package at the same version everywhere, or only detected in
// one workspace, isn't worth a fleet-level callout.
export function aggregateDependencyDrift(perWorkspace: WorkspaceVersions[]): DependencyDriftEntry[] {
  const byPackage = new Map<string, Map<string, Set<string>>>();
  for (const ws of perWorkspace) {
    for (const [pkg, version] of Object.entries(ws.versions)) {
      if (!version || version === 'unknown') continue;
      const byVersion = byPackage.get(pkg) ?? new Map<string, Set<string>>();
      const workspaces = byVersion.get(version) ?? new Set<string>();
      workspaces.add(ws.workspace);
      byVersion.set(version, workspaces);
      byPackage.set(pkg, byVersion);
    }
  }
  const drift: DependencyDriftEntry[] = [];
  for (const [pkg, byVersion] of byPackage) {
    if (byVersion.size < 2) continue;
    drift.push({ package: pkg, versions: [...byVersion.entries()].map(([version, ws]) => ({ version, workspaces: [...ws] })) });
  }
  return drift.sort((a, b) => b.versions.length - a.versions.length);
}

export interface WorkspacePostureInput {
  workspace: string;
  candidates: Candidate[];
  testCoverage?: { ran: boolean; overallPct?: number };
}

export function aggregateFleetPosture(perWorkspace: WorkspacePostureInput[]): FleetPostureEntry[] {
  return perWorkspace.map((ws) => {
    const byDimension: Partial<Record<Dimension, number>> = {};
    for (const c of ws.candidates) byDimension[c.dimension] = (byDimension[c.dimension] ?? 0) + 1;
    return { workspace: ws.workspace, candidatesByDimension: byDimension, testCoverage: ws.testCoverage };
  });
}

// --- I/O orchestration ---

function readJSONSafe(p: string): any {
  if (!existsSync(p)) return undefined;
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return undefined;
  }
}

// Minimal manifest.json for a workspace no adapter matched: one work unit
// holding every scanned file, stack 'generic'. It exists only so
// prepare-file-review.ts (which reads workUnits from manifest.json) can batch
// the workspace's files; no collectors ran, so none are listed.
export function buildGenericManifest(
  files: { path: string; text: string }[],
  coverage: Coverage,
  generatedAt = new Date().toISOString()
): Manifest {
  return {
    stack: 'generic',
    detectedVersions: {},
    generatedAt,
    rulesVersion: '2',
    coverage,
    collectors: [],
    workUnits: [
      {
        id: 'all-files',
        files: files.map((f) => f.path),
        approxTokens: Math.ceil(files.reduce((n, f) => n + f.text.length, 0) / 4),
      },
    ],
  };
}

// Distinct files the per-file review pass (Step 3.7) actually reported as
// reviewed for a workspace — the union of every batch's `reviewed` array, the
// same proof-of-exhaustiveness FILE_REVIEW.md asks each subagent to write.
export function countReviewedFiles(workspaceRoot: string): number {
  const dir = join(workspaceRoot, '.claude', 'cqa', 'files');
  if (!existsSync(dir)) return 0;
  const seen = new Set<string>();
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.findings.json')) continue;
    const data = readJSONSafe(join(dir, name));
    if (Array.isArray(data?.reviewed)) for (const f of data.reviewed) seen.add(String(f));
  }
  return seen.size;
}

export interface FileReviewFinding {
  workspace: string;
  file: string;
  line?: number;
  severity?: string;
  dimension?: string;
  category?: string;
  description?: string;
  confidence?: string;
  judged?: boolean; // true when it went through discovery-judgment (see readAdapterlessFindings)
}

// Raw per-file findings for one workspace, tagged with the workspace id. Used
// for adapter-less workspaces, where nothing else (judgment, merge, report)
// ever sees them — so the fleet report surfaces them directly, unjudged.
export function readFileReviewFindings(workspaceRoot: string, workspaceId: string): FileReviewFinding[] {
  const dir = join(workspaceRoot, '.claude', 'cqa', 'files');
  if (!existsSync(dir)) return [];
  const out: FileReviewFinding[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.findings.json')) continue;
    const data = readJSONSafe(join(dir, name));
    if (!Array.isArray(data?.findings)) continue;
    for (const f of data.findings) {
      if (!f || typeof f.file !== 'string') continue;
      out.push({
        workspace: workspaceId,
        file: f.file,
        line: typeof f.line === 'number' ? f.line : undefined,
        severity: f.severity,
        dimension: f.dimension,
        category: f.category,
        description: f.description,
        confidence: f.confidence,
      });
    }
  }
  return out;
}

// What the fleet report should show for an adapter-less workspace. Once its
// per-file findings have been through discovery-judgment (merge-discovery.ts
// handles a workspace with no units/ directory) the judged result is used:
// confirmed findings, plus the ones still needing context, marked as such.
// Otherwise the raw per-file findings are returned, flagged as unjudged.
export function readAdapterlessFindings(workspaceRoot: string, workspaceId: string): FileReviewFinding[] {
  const judged = readJSONSafe(join(workspaceRoot, '.claude', 'cqa', 'discovery-findings.judged.json'));
  if (judged && (Array.isArray(judged.confirmed) || Array.isArray(judged.needsContext))) {
    const map = (f: any, confidence: string): FileReviewFinding => ({
      workspace: workspaceId,
      file: String(f?.evidence?.[0]?.file ?? ''),
      line: typeof f?.evidence?.[0]?.line === 'number' ? f.evidence[0].line : undefined,
      severity: f?.severity,
      dimension: f?.dimension,
      category: f?.category,
      description: f?.description,
      confidence,
      judged: true,
    });
    return [...(judged.confirmed ?? []).map((f: any) => map(f, 'CONFIRMED')), ...(judged.needsContext ?? []).map((f: any) => map(f, 'NEEDS_CONTEXT'))].filter((f) => f.file);
  }
  return readFileReviewFindings(workspaceRoot, workspaceId).map((f) => ({ ...f, judged: false }));
}

function readScannedFileTexts(workspaceRoot: string, cfg: EnumerateConfig): { path: string; text: string }[] {
  const { files } = enumerate(workspaceRoot, cfg);
  const out: { path: string; text: string }[] = [];
  for (const f of files) {
    if (!f.scanned) continue;
    try {
      out.push({ path: f.path, text: readFileSync(join(workspaceRoot, f.path), 'utf8') });
    } catch {
      continue;
    }
  }
  return out;
}

export function runMonorepoScan(repoRoot: string): MonorepoManifest {
  const targets = detectWorkspaces(repoRoot);

  const workspaces: WorkspaceSummary[] = [];
  const dupInputs: DuplicationFileInput[] = [];
  const edgeInputs: WorkspaceFileInput[] = [];
  const versionsPerWorkspace: WorkspaceVersions[] = [];
  const postureInputs: WorkspacePostureInput[] = [];

  const allRoots = targets.map((t) => t.root);

  for (const target of targets) {
    const id = workspaceId(repoRoot, target.root);

    if (target.adapter) {
      const scopedAdapter = excludeNestedWorkspaces(target.adapter, target.root, allRoots);
      console.log(`[cqa] [monorepo] running pipeline for ${id} (${target.adapter.id})`);
      const { manifest, candidateCount } = runPipeline(target.root, scopedAdapter);
      const fileBatches = buildFileBatches(manifest);
      workspaces.push({
        workspace: id,
        root: target.root,
        adapterId: target.adapter.id,
        sourceFiles: manifest.coverage.sourceFiles,
        workUnits: manifest.workUnits.length,
        candidates: candidateCount,
        fileReviewFiles: fileBatches.reduce((n, b) => n + b.files.length, 0),
        fileReviewBatches: fileBatches.length,
      });

      for (const f of readScannedFileTexts(target.root, scopedAdapter)) {
        dupInputs.push({ workspace: id, file: f.path, text: f.text });
        edgeInputs.push({ workspace: id, workspaceRoot: target.root, file: f.path, text: f.text });
      }

      versionsPerWorkspace.push({ workspace: id, versions: detectVersions(target.root, target.adapter.versionRelevantPackages) });

      const candidates: Candidate[] = readJSONSafe(join(target.root, '.claude', 'cqa', 'candidates.json')) ?? [];
      const coverage = readJSONSafe(join(target.root, '.claude', 'cqa', 'coverage-summary.json'));
      postureInputs.push({
        workspace: id,
        candidates,
        testCoverage: coverage ? { ran: !!coverage.ran, overallPct: coverage.overallPct } : undefined,
      });
    } else {
      console.log(`[cqa] [monorepo] no adapter matched ${id} — generic per-file review + mechanical scanning only (${target.reason ?? 'unknown reason'})`);
      const scopedFallback = excludeNestedWorkspaces(GENERIC_FALLBACK, target.root, allRoots);
      const scannedFiles = readScannedFileTexts(target.root, scopedFallback);
      const genericManifest = buildGenericManifest(scannedFiles, enumerate(target.root, scopedFallback).coverage);
      const genericDir = join(target.root, '.claude', 'cqa');
      mkdirSync(genericDir, { recursive: true });
      writeFileSync(join(genericDir, 'manifest.json'), JSON.stringify(genericManifest, null, 2));
      const genericBatches = buildFileBatches(genericManifest);
      workspaces.push({
        workspace: id,
        root: target.root,
        adapterId: null,
        reason: target.reason,
        sourceFiles: scannedFiles.length,
        fileReviewFiles: genericBatches.reduce((n, b) => n + b.files.length, 0),
        fileReviewBatches: genericBatches.length,
      });
      for (const f of scannedFiles) {
        dupInputs.push({ workspace: id, file: f.path, text: f.text });
        edgeInputs.push({ workspace: id, workspaceRoot: target.root, file: f.path, text: f.text });
      }
    }
  }

  const duplication = findDuplicateBlocks(dupInputs);
  const { clusters: duplicationClusters, summary: duplicationSummary } = clusterDuplicates(duplication);
  const crossService = findCrossServiceEdges(edgeInputs);
  const dependencyDrift = aggregateDependencyDrift(versionsPerWorkspace);
  const fleetPosture = aggregateFleetPosture(postureInputs);

  const manifest: MonorepoManifest = {
    generatedAt: new Date().toISOString(),
    repoRoot,
    workspaces,
    duplication,
    duplicationClusters,
    duplicationSummary,
    crossService,
    dependencyDrift,
    fleetPosture,
  };

  const outDir = join(repoRoot, '.claude', 'cqa');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'system-manifest.json'), JSON.stringify(manifest, null, 2));

  const matchedCount = workspaces.filter((w) => w.adapterId).length;
  console.log(`[cqa] monorepo scan complete: ${matchedCount}/${workspaces.length} workspaces matched an adapter (${workspaces.length - matchedCount} scanned mechanically only, no adapter)`);
  const totalFileBatches = workspaces.reduce((n, w) => n + (w.fileReviewBatches ?? 0), 0);
  const totalFiles = workspaces.reduce((n, w) => n + (w.fileReviewFiles ?? 0), 0);
  const genericFiles = workspaces.filter((w) => !w.adapterId).reduce((n, w) => n + (w.fileReviewFiles ?? 0), 0);
  console.log(`[cqa] per-file review (Step 3.7) will cover ${totalFiles} files in ${totalFileBatches} subagent batches across all workspaces (${genericFiles} of those files are in adapter-less workspaces: per-file review and judgment of its findings, but no scoring or own report)`);
  console.log(`[cqa] ${estimateOneLine(estimateFleet(workspaces))}`);
  console.log(`[cqa] duplication: ${duplicationSummary.clusters} cluster(s) of ${duplicationSummary.minLines}+ lines (${duplicationSummary.crossWorkspaceClusters} cross-workspace, ${duplicationSummary.withinWorkspaceClusters} within one workspace), ~${duplicationSummary.duplicatedLines} removable lines; ${duplication.length} raw pairwise block(s)`);
  console.log(`[cqa] cross-service edges: ${crossService.length}`);
  console.log(`[cqa] dependency drift: ${dependencyDrift.length} package(s) at inconsistent versions across workspaces`);
  console.log(`[cqa] wrote ${outDir}/system-manifest.json`);

  return manifest;
}

function main() {
  const target = process.argv[2] ?? process.cwd();
  runMonorepoScan(target);
}

if (require.main === module) {
  main();
}
