import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Manifest } from './types';

// Deterministic prep for the per-file review pass (runs BEFORE the per-unit
// discovery pass). Flattens every work unit's files into one de-duplicated
// list and slices it into batches. Each batch becomes one subagent that reviews
// every file in it independently — a file is read alone, never in the context
// of its unit's other files (that is the unit pass's job).

export const DEFAULT_BATCH_SIZE = 8;

export interface FileBatch {
  batchId: string;
  unitIds: string[]; // units the batch's files belong to, for provenance
  files: string[];
}

export function buildFileBatches(manifest: Pick<Manifest, 'workUnits'>, batchSize = DEFAULT_BATCH_SIZE): FileBatch[] {
  const size = Math.max(1, Math.floor(batchSize));
  const owner = new Map<string, string>(); // file -> first unit that lists it
  for (const u of manifest.workUnits) {
    for (const f of u.files) if (!owner.has(f)) owner.set(f, u.id);
  }
  // Sorted so files from the same directory land in the same batch — gives each
  // subagent consistent local conventions without ever mixing units on purpose.
  const files = [...owner.keys()].sort();
  const batches: FileBatch[] = [];
  for (let i = 0; i < files.length; i += size) {
    const slice = files.slice(i, i + size);
    batches.push({
      batchId: `files-${String(batches.length + 1).padStart(3, '0')}`,
      unitIds: [...new Set(slice.map((f) => owner.get(f)!))],
      files: slice,
    });
  }
  return batches;
}

function main() {
  const repoRoot = process.argv[2] ?? process.cwd();
  const batchSize = process.argv[3] ? Number(process.argv[3]) : DEFAULT_BATCH_SIZE;
  const dir = join(repoRoot, '.claude', 'cqa');
  const manifest: Manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  const batches = buildFileBatches(manifest, batchSize);
  const fileCount = batches.reduce((n, b) => n + b.files.length, 0);

  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'file-review-input.json'), JSON.stringify({ batchSize, fileCount, batches }, null, 2));
  console.log(`[cqa] file-review-input.json: ${fileCount} files in ${batches.length} batches of up to ${batchSize}`);
}

if (require.main === module) {
  main();
}
