# Code Quality Analyzer — deterministic driver (v0.3)

The non-AI foundation of the analyzer. It does the work LLMs are bad at —
enumerating files, resolving imports, and gathering mechanical findings
exhaustively and reproducibly — and hands the AI passes small, bounded inputs.

No AI in this directory. It runs in Claude Code (or any Node 22 shell) and
writes two files the AI passes consume.

## What it does

1. **Enumerate** every file in the repository (see "Review scope" below),
   classify each by role (entry / source / test / story / generated / mock) and
   kind (code / style / markup / script / config / ci / docs / text), and
   exclude only what must not or need not be reviewed, with a recorded reason.
   Coverage is reported honestly (reviewed by kind vs excluded by reason).
2. **Build an import graph** over the JS/TS files using the TypeScript compiler
   itself — the same resolution the project's own build uses — so path aliases
   (`@/`), barrel re-exports, and dynamic imports resolve exactly, not by
   pattern matching.
3. **Cluster the graph** by actual coupling (not directory structure or
   traversal order) and **pack clusters** into bounded **work units** under a
   token budget, excluding high fan-in hub files from merging unrelated
   clusters together. Non-code files (CSS, JSON, YAML, docs) are glued to the
   unit of their directory by synthetic same-directory edges used for
   clustering only. Every real import that crosses a unit boundary is recorded
   as a cross-cluster edge for the reconciliation pass to examine.
4. **Collect candidates** from several deterministic sources, normalized into
   one schema:
   - **regex** — first-party patterns (`patterns.ts`). Most are stack-agnostic
     language/runtime smells (SQL-by-concatenation, weak hashes, suppressed
     type checks, `any`, ...); a rule tied to a specific framework/CMS (Next.js
     image/data-fetching conventions, Contentful token exposure, AWS IAM/ARN
     patterns) is tagged with the stack(s) it applies to via `stacks`, and
     `rulesForStack()` filters the set run against a given repo so a Next.js
     rule never fires against a Lambda repo and vice versa.
   - **eslint** — runs your configured eslint (custom rules included) and
     harvests its AST-grade findings (hooks deps, a11y, react/next rules).
   - **npm audit** — dependency vulnerabilities, mapped to Security severities.
   - **graph** — promotes import-orphans to a "possibly unused module" finding.

Every candidate is anchored to `file:line` evidence. These are *candidates*,
not confirmed findings — the AI judgment pass decides which are real.

Collectors are best-effort: if eslint or npm audit can't run, that collector is
skipped and the reason is recorded in the manifest. Nothing crashes.

## Run it

From the repo root:

```bash
npx tsx tools/cqa/index.ts
node --experimental-strip-types tools/cqa/index.ts   # zero-dep, Node 22.18+
npx tsx tools/cqa/index.ts C:/lhw/dotcomV2           # explicit root
```

eslint runs over `src` and can take a minute. To change how it's invoked, edit
`eslintCmd` in `config.ts`. To turn a collector off, flip its flag in
`config.collectors`.

## Outputs (`.claude/cqa/`)

- **`manifest.json`** — stack/versions, honest coverage breakdown, per-collector
  status (ran / skipped + why), and the clustered work units.
- **`candidates.json`** — all candidates grouped by rule, each with evidence and
  a `collector` provenance tag. Sorted by severity then count.
- **`coverage-summary.json`** — real Jest/Istanbul line coverage (`collectTestCoverage`
  in `collectors.ts`): overall %, and every file below `coverageThreshold`.
  Reported, never severity-weighted — see the comment on `TestCoverageResult`
  for why a continuous % doesn't belong in the defect-density score.

These feed the AI passes, run in this order inside Claude Code:

1. **`VERSION_BRIEF.md`** — Context7-grounded version-rules brief →
   `.claude/cqa/version-brief.json`.
2. **`PROJECT_DOCS_BRIEF.md`** — summarizes the project's own markdown docs
   (always including a root `CLAUDE.md` if present) into exonerating context
   *and* explicit house rules → `.claude/cqa/project-docs-brief.json`. The
   `rules` field is how a project's own stated conventions ("API routes must
   validate input with zod") get actively checked by Discovery, not just
   used to dismiss false positives.
3. **`FILE_REVIEW.md`** — every file reviewed individually, in isolation
   (batches of ~8 files per subagent, from `prepare-file-review.ts`) →
   `.claude/cqa/files/<batchId>.findings.json`.
   **`DISCOVERY.md`** — per-unit semantic read, focused on how a unit's files
   interact → `merge-discovery.ts` (merges both, per-file wins on a
   file/line/dimension collision) → `.claude/cqa/discovery-findings.json`.
4. **`JUDGMENT.md`** (static candidates) and **`DISCOVERY_JUDGMENT.md`**
   (semantic findings) — both confirm/reject passes →
   `.claude/cqa/findings.json` / `.claude/cqa/discovery-findings.judged.json`.
5. **`RECONCILIATION.md`** — cross-cluster pass → `merge-reconciliation.ts` →
   `.claude/cqa/reconciliation-findings.json`.
6. **`HOLISTIC.md`** — cross-cutting synthesis → `.claude/cqa/holistic.json`.
7. **`REFUTE.md`** — adversarial re-check of every High/Critical finding →
   `apply-refute.ts` → `.claude/cqa/refute-result.json`.
8. **`STORYBOOK_COVERAGE.md`** — optional, only when
   `npx tsx tools/cqa/prepare-storybook-coverage.ts` found component/story
   pairs with a candidate prop gap — AI-confirmed Storybook prop/variant
   coverage gaps → `merge-storybook-coverage.ts` →
   `.claude/cqa/storybook-coverage-findings.json`. Same scoring treatment as
   Jest coverage: a coverage-gap check, reported not weighted.

Once all passes have run, two deterministic (no-AI) steps turn the result
into a client-facing report:

9. **`scorer.ts`** — severity-weighted-density scoring (fixed point weights per
   severity, normalized per thousand lines of source), graded A–E per category
   and overall, plus the unweighted Jest/Storybook coverage figures passed
   through → `.claude/cqa/score.json`. Run: `npx tsx tools/cqa/scorer.ts`.
10. **`report.ts`** — renders `score.json` plus every judged/reconciled finding
   (minus anything the refute pass rejected) into a single self-contained HTML
   report, including a "reviewed and dismissed" section for refuted and
   needs-context findings, and a Coverage section with Jest line coverage and
   Storybook prop gaps → `.claude/cqa/report.html`. Run:
   `npx tsx tools/cqa/report.ts`.

## Review scope

The rule is: **everything in the repository is reviewed except files that must
never be read and files that are not authored text.** This holds for every
adapter and is implemented in `scope.ts` + `enumerate.ts` (the old behavior —
JS/TS under the adapter's `srcDir` only — is `reviewAll: false`).

Reviewed: source, tests, stories and mocks, CSS/SCSS, HTML and templates, shell
and other scripts, JSON/YAML/TOML/XML config, Dockerfiles, CI/CD definitions
(`.github/**`, GitLab, Azure, Jenkins, CircleCI), hidden config (`.husky`,
`.claude/settings.json`), markdown and other text.

Never read, scanned, sent to a model or quoted: **env and secret files** —
`.env`, `.env.*` (including `.env.example`), `*.env`, `*.pem`/`*.key`/`*.p12`/
`*.pfx`/`*.jks`, `id_rsa*`, `.npmrc`/`.netrc`/`.pypirc`, `credentials*.json|yml`,
`secrets.json|yml`, `*.tfvars`/`*.tfstate`, service-account JSON, `.aws/` `.ssh/`
and similar — matched by name, **plus any other file whose content contains a
private-key block**. Data-file names only: `secrets.ts` or `credentials.js` are
code and stay reviewable. A credential inside an otherwise-reviewed file is
masked (`[REDACTED]`) in candidate snippets, and the playbooks tell reviewers
not to quote values; but a reviewer still reads that file, so rotate anything
real a finding points to.

Excluded with a recorded reason (visible in `manifest.json` → `coverage`):
dependency/VCS/build-output directories, the pipeline's own `.claude/cqa*`
output, lockfiles (dependencies are covered by npm audit), binaries and media,
SVG, minified/bundled/`.map` files, license text, empty files, files over
200 KB (almost always data or generated), plus each adapter's codegen,
vendored-library and nested-workspace rules.

Per-kind rules: `patterns.ts` rules declare `kinds` (default: code only; `'all'`
for language-independent checks such as secrets), so a JS smell never fires on
CSS or YAML. There are rules for CI workflows (unpinned third-party actions,
`pull_request_target`, expression injection, `curl | sh`, inline credentials)
and CSS (`!important`, and for `aem-eds` the project's mobile-first rule).
`FILE_REVIEW.md` has a per-kind "what to look for" section.

Cost scales with the reviewed token volume, which is now several times the old
JS-only figure on repos with a lot of CSS, config and docs; check
`coverage.reviewedByKind` and the per-file batch count before a run. The levers
are `MAX_FILE_BYTES` and `REVIEWABLE_SKIP_REASONS` in `scope.ts`.

## Integrity checks on AI output

Subagents are the least reliable link, so the boundaries between AI output and
deterministic code are checked rather than trusted:

- **`validate-ai-output.ts <repo> [files|units|reconciliation|all] [--fix]`** —
  run after the per-file (3.7), per-unit (4) and reconciliation (7) passes and
  *before* the corresponding `merge-*.ts`. It checks that each file parses
  (repairing bare backslashes, e.g. a regex written `\w` inside a JSON string),
  that every finding is well-formed with a repo-relative path, that its
  `file:line` really holds the cited snippet (±3 lines), and that coverage is
  complete (every batch file listed in `reviewed`, every unit present with a
  `summary`, every reconciliation group reviewed). `--fix` repairs the two
  mechanical cases — invalid escapes, and a wrong line whose snippet appears
  exactly once in the file. Exit code 1 if anything remains.
- **`apply-verdicts.ts` / `apply-discovery-verdicts.ts` / `apply-refute.ts`**
  compare the verdict file against the `*-input.json` the judge was shown and
  refuse to write on any mismatch: an input id with no verdict, a verdict id that
  matches nothing, a duplicate, an invalid value, or candidate ids that changed
  since the input was prepared. Previously an unmatched verdict was ignored and
  its candidate silently demoted to NEEDS_CONTEXT. `--allow-missing` demotes
  uncovered candidates on purpose; it never overrides stale or unknown ids. The
  discovery judge may only lower severity, so a raised one is clamped.
- **Stable ids.** A candidate id hashes its evidence `file:line` list. File paths
  are normalized to one repo-relative, forward-slashed form (`toRepoRelative`,
  case-insensitive on the root) so the same finding gets the same id however the
  driver was invoked — the eslint collector used to leave absolute paths when
  the target was passed with forward slashes, minting different ids for the same
  finding. Ids still change if the file *content* shifts a finding's line, so do
  not re-run the driver or `merge-discovery.ts` between a prepare script and its
  apply script.

## Stack adapters

`config.ts`'s `adapters` registry (first `detect()` match wins):

| id | detected by | notes |
|---|---|---|
| `next-contentful` | `next` dependency | `src/`, alias `@/`, full eslint + Jest coverage |
| `aws-lambda-cdk` | `cdk.json` / CDK or Lambda deps / CDK ancestor | per-service; fleet mode |
| `aem-eds` | `scripts/aem.js` + `blocks/` (or `head.html`) | AEM Edge Delivery Services / xwalk sites |

**`aem-eds`** specifics: plain-JS ES modules, no `src/`, no tsconfig.
Blocks are loaded by a *computed* `import()` that static analysis can't follow,
so every `blocks/<n>/<n>.js` (plus `scripts/{scripts,delayed,editor-support*}.js`,
`ue/scripts/ue.js`, Sidekick plugins) is declared an entry point — otherwise
every block would be reported as an orphan. Vendored code (`scripts/aem.js`,
`*.min.js`) and migration tooling (`tools/importer`, `page-migrations`) are
excluded with a recorded reason and listed under `notMeasured`. eslint runs
with the project's own flat config via `npx --no-install` (a checkout without
`node_modules` records a skipped collector rather than downloading an unpinned
eslint), with `linebreak-style` off so CRLF Windows checkouts don't drown the
report. npm audit runs `--omit=dev` (EDS projects ship zero runtime deps).
CSS, Universal Editor models, and PageSpeed are **not** measured. A fleet of
EDS sites (e.g. `C:\lundbeck`) runs in monorepo mode; `duplication.ts` is
especially useful there because sites forked from one boilerplate share blocks.

## Monorepo / fleet mode

A target with no root `package.json` (a collection of independently-
deployable services, e.g. a fleet of Lambda/CDK packages) is driven by
`monorepo.ts` instead of the single-package path in `index.ts`'s `main()` —
`commands/run-cqa.md`'s "Monorepo mode" section is the authoritative
orchestration doc. Two things exist only in this mode, both running across
**every** discovered workspace (adapter-matched or not — a workspace with no
matching adapter still gets these two, just not the full AI pipeline):

- **`duplication.ts`** — shingled/hashed near-duplicate code-block detection.
  Works for a single workspace too (closes the `notMeasured: 'Exact
  duplication %'` gap every `AdapterConfig` has always had), but its real
  value in monorepo mode is cross-service: the same block of logic
  re-implemented in two unrelated Lambda packages.
  `clusterDuplicates()` then groups the raw pairwise blocks (min 15 lines) into
  clusters — one per duplicated region, listing every copy — so a file pasted
  into 8 lambdas is one cluster, not 28 pairs. The report and synthesis use
  clusters (cross-workspace first); raw pairs stay in `system-manifest.json`.
- **`cross-service.ts`** — heuristic coupling detection for services that
  don't talk via TypeScript imports (the compiler-based `graph.ts` is
  correctly blind to this — each workspace is its own separate
  `ts.createProgram`): CDK cross-stack `exportName`/`Fn.importValue` pairs,
  two services independently referencing the same SSM/DynamoDB/SQS/SNS/
  EventBridge resource name, and a CDK stack's `NodejsFunction` `entry:`
  path resolving to a sibling lambda workspace.

`monorepo.ts` also aggregates two fleet-level rollups from data each
workspace's own run already produces (no new detection logic): dependency/
runtime version drift across the fleet, and a per-workspace posture summary
(candidate counts by dimension, test coverage %). Everything is written to
`system-manifest.json`; `prepare-system-holistic.ts` + `SYSTEM_HOLISTIC.md`
(the fleet-scale counterpart to the per-workspace `HOLISTIC.md`) synthesize
it into a narrative, and `system-report.ts` renders the fleet-level
`report.html`, linking out to each fully-reviewed workspace's own report.

**Per-file review in monorepo mode.** Every workspace runs the per-file pass
(Step 3.7), adapter-matched or not. `system-manifest.json` records
`fileReviewFiles` / `fileReviewBatches` per workspace so the Phase A budget
checkpoint can price it, and the fleet report shows files reviewed vs. planned
(read from each workspace's `files/*.findings.json`) so a partial pass is
visible. Adapter-matched workspaces then go on through judgment, scoring and
their own report. Workspaces with no matching adapter get a minimal
`stack: "generic"` manifest (one work unit holding all their files, written by
`monorepo.ts`) so the same pass can run, and stop there: their findings are
unscored and never reconciled or refuted. `merge-discovery.ts` accepts a
workspace with no `units/` directory, so their per-file findings can still go
through discovery-judgment; the fleet report then shows them as judged
(confirmed / needs-context) rather than as unjudged leads, in a separate
section, and the system-holistic pass receives them as `unmatchedFileFindings`
with a `judged` flag.

**Fleet orchestration (`fleet.ts`).** Phase B used to be a recipe the
orchestrating agent improvised — and the first fleet run lost a batch that was
never dispatched and produced no per-workspace cost. `fleet.ts` makes the plan
an artifact on disk:

| Command | Does |
|---|---|
| `estimate` | Phase B token and dollar estimate from the Phase A manifest (`estimate.ts`; the scan prints a one-liner) |
| `overview` | every stage: workspaces taking part, tasks done, workspaces merged |
| `depth` | writes `depth.json` per matched workspace (full or light, and why) |
| `plan <stage>` | runs the stage's prepare script per workspace, splits into chunks of at most 40, packs chunks from different workspaces into dispatches of at most 45 items, writes `fleet/<stage>.tasks.json`; refuses when a prerequisite stage has not been merged; resumes after an interruption for `file-review` and `discovery` |
| `dispatch <stage>` | a short prompt per task still missing output; the subagent fetches its full prompt itself, so the orchestrator never pastes long paths |
| `prompt <stage> <taskId>` | the standard subagent prompt for one task |
| `status <stage>` | which tasks have all their outputs; exits non-zero and names the missing ones |
| `merge <stage> [--apply]` | per workspace: repair bare backslashes, check every id has exactly one verdict, write the canonical file, run the apply script |
| `tokens <stage> <taskId> <n>` | attribute a dispatch's tokens to its workspaces (proportional to items), into `cost-ledger.json` |
| `cost` | per-workspace and fleet `cost.json` from the ledger; tokens budgeted without attribution are reported as such |
| `briefs` | give every matched workspace a version/docs brief (copied from the fleet brief, or explicitly empty) |

Stages, in pipeline order: `file-review`, `discovery`, `judgment`, `discovery-judgment`, `reconciliation`, `holistic`, `refute`.
`plan` enforces what each needs (`discovery` ← `file-review`; `discovery-judgment` ← both; `reconciliation` ← `discovery`; `holistic` ← `discovery`, `judgment`; `refute` ← `judgment`, `discovery-judgment`, `reconciliation`), using a merged marker written by a clean `merge`. The estimate's per-item costs (about 15k tokens per file reviewed, 94k per work unit, 3k per judged finding) were measured on one fleet and are a planning figure.
`status.ts <repo> tokens <n> --ws <workspace> --stage <stage>` attributes spend
for stages that are not packed (per-file review, discovery).

**Review depth.** Every matched workspace gets per-file review, discovery,
static judgment and discovery-judgment. Only workspaces with two or fewer work
units are "light" and skip reconciliation, holistic and refutation (`depth.ts`).
The old rule also skipped discovery-judgment for them, which left their
AI-found findings unjudged and unscored and made them grade better than large
workspaces with the same kind of problems; in a real 28-workspace run every
grade ended up E once those findings were judged. The decision is written to
`depth.json`, rendered as a "Review depth" section in each workspace report,
and shown as a column in the fleet table.

**Collectors that did not run.** A collector that failed (no ESLint config, a
failed `npm audit`) is listed under "Not measured this run" in that
workspace's report, so an absence of findings is never mistaken for a clean
result.

## Extending it

- **More collectors:** add to `collectors.ts` (e.g. Snyk `snyk test --json`).
  Return `Candidate[]` and a `CollectorStatus`; the pipeline merges them.
- **More first-party rules:** add to `patterns.ts`.
- **Another stack (WordPress):** add a sibling config to `config.ts` selected by
  detection; `enumerate`, `graph`, the collectors framework, and the schema are
  stack-agnostic.

## Known limits (v0.3)

- A genuinely large, tightly-coupled cluster can still exceed the token
  budget and get split internally by `packClusters` — hub-file exclusion in
  `clusterFiles` keeps this to the rare feature area rather than most of the
  codebase, but when it happens the import that got split across units is
  recorded as a cross-cluster edge, so the reconciliation pass still covers it.
- Cross-collector dedupe covers a declarative allowlist of known regex/eslint
  rule overlaps (`collectors.ts`'s `KNOWN_OVERLAPS`), not every possible
  overlap; full semantic dedupe is the judgment pass's job either way — it
  won't confirm the same issue twice even for an overlap not on that list.
- eslint output can be high-volume; curating it to a client-appropriate set is
  the judgment pass's job, not the driver's.
- `duplication.ts` is exact/near-exact text matching (post-normalization),
  not semantic/renamed-identifier matching — a copy-pasted-then-renamed block
  won't be caught. It also reports N-way duplicates (the same block in 3+
  locations) as separate pairwise blocks rather than one unified block.
- `cross-service.ts` is heuristic: a shared literal string (an SSM path, a
  table name) could coincidentally match across two genuinely unrelated
  services. Candidates, not verified architecture — same trust model as
  every other collector.
