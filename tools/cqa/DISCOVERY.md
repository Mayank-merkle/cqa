# CQA Discovery Pass — Pass 1 of the AI scan (run inside Claude Code)

(Pass 0, `FILE_REVIEW.md`, runs first and reviews each file individually.)

This is where the AI *finds* things the tools can't express. It runs over the
bounded work units the driver already produced, one unit per subagent.

## Orchestration (for the main Claude Code agent)
1. Ensure `.claude/cqa/version-brief.json` exists — if not, run `VERSION_BRIEF.md`
   first. Ensure `.claude/cqa/project-docs-brief.json` exists — if not, run
   `prepare-docs-brief.ts` then `PROJECT_DOCS_BRIEF.md` first. Read
   `.claude/cqa/manifest.json`. It contains `workUnits` — a FIXED list, each
   with an `id` and a `files` array.
2. For EACH work unit, extract (a) the relevant entries from
   `.claude/cqa/version-brief.json` (matching the unit's stack/framework —
   e.g. the `next`, `react`, `typescript` entries for this codebase) and (b)
   any `project-docs-brief.json` entries whose `relevantTo` patterns match
   the unit's files — including every entry tagged `["**"]` (e.g. a root
   `CLAUDE.md`), which applies to every unit — then launch ONE subagent with
   the "Per-unit task" below, giving it that unit's `files` list AND both
   extracted briefs. Process sequentially, or in small parallel batches.
3. Each subagent writes `.claude/cqa/units/<unitId>.findings.json`.
4. Hard rule: do NOT exceed the work-unit list, and subagents do NOT spawn
   further subagents. The fixed list is your budget — this prevents runaway
   token use.
5. When all units are done, stop. Aggregation happens in code (next step).

## Per-unit task (for each subagent)
You are reviewing ONE bounded unit of this codebase. Read the unit's files
and find **semantic** code-quality issues that a linter cannot express.
You are also given the relevant excerpt of `.claude/cqa/version-brief.json`
for this stack — use it, not training priors, when a finding depends on
current framework behavior (is this deprecated, will this break in the next
major version) — and any matching excerpt of `.claude/cqa/project-docs-brief.json`,
the project's own documented architecture decisions. Each project-docs-brief
entry carries two different things; use them differently:

- **`summary`** is exonerating context — it takes precedence over generic
  pattern-matching. If a doc explains *why* a pattern exists (e.g. multiple
  requests per page render is a documented workaround for a response-size
  limit, not an accidental N+1), do not flag the documented pattern as a
  bug — a project's own stated rationale beats a surface-level resemblance
  to a known anti-pattern every time.
- **`rules`** are standing house rules this project's own team has stated as
  requirements (often from a root `CLAUDE.md`) — actively check this unit's
  files against every `rules` entry whose doc applies to it (including any
  entry tagged `relevantTo: ["**"]`), and report a **violation of a stated
  project rule** as its own finding category when you find one, the same way
  you'd report any other semantic finding below. A rule violation is not
  automatically High/Critical — judge its severity on the same scale as
  everything else, based on actual impact, not on the fact that it's a
  stated rule.

Use the "Look for" list below that matches the unit's stack — read it off
`.claude/cqa/manifest.json`'s `stack` field (or the per-workspace manifest's
`stack` field, for a monorepo scan). These are variants of the same task, not
separate passes — run exactly one per unit, matching its stack.

### Look for (stack: `next-contentful`)
- N+1 / sequential data fetching that should be parallel or batched —
  *unless* a project doc already explains why it's structured that way
- Missing cleanup → leaks (effects, subscriptions, listeners, timers)
- Unsafe handling of CMS/externally-sourced rich content before render
- Server/client boundary problems (secrets or server-only code reaching a
  `'use client'` component; needless `'use client'`)
- Deprecated-by-version API usage for this stack
- Race conditions, unhandled rejections, swallowed errors
- Business-logic smells visible in the code (not business-rule correctness —
  that's a later v2 pass)

### Look for (stack: `aws-lambda-cdk`)
- Cold-start-sensitive initialization done outside the handler's module scope
  in a way that's actually *harmful* (e.g. a per-invocation secret fetch or
  connection setup that should be hoisted to module scope to be reused across
  warm invocations) — not simply "there's code above the handler", which is
  the normal and correct place for a reused client/connection
- AppSync resolver (`functions/*.js`, `resolvers/*.js`) or Lambda-backed
  resolver logic that does N+1 data fetching per item instead of batching
  (e.g. a per-record SSM/DynamoDB/API call inside a loop over a GraphQL list
  field) — unless a project doc already explains why
- Missing or clearly inadequate failure handling for async/event-driven
  infra: no DLQ or retry policy on a queue/event-driven Lambda, an
  unhandled-rejection path that would silently drop an event
- Overly broad IAM — `iam.PolicyStatement` / grants using `actions: ['*']`,
  wildcard resources (`resource: '*'`) where the construct could scope to a
  specific ARN, or a Lambda given a managed admin-style policy for a
  narrow task
- Secrets or credentials read from a plain environment variable / hardcoded
  in CDK code instead of Secrets Manager, SSM SecureString, or a CDK secret
  construct
- Unbounded `Promise.all`/concurrent fan-out from a batch event
  (SQS/EventBridge/S3) with no concurrency cap, risking throttling
  downstream services
- Deprecated-by-version CDK/AWS SDK v2 vs v3 API usage for the versions this
  repo runs

### Look for (stack: `aem-eds`)
AEM Edge Delivery Services site: vanilla ES modules, no build step, blocks in
`blocks/<name>/<name>.js` exporting `decorate(block)`, loaded at runtime by
`aem.js` through a computed `import()`. The project's own `AGENTS.md` is the
authority on conventions — its hard constraints are in the project-docs brief's
`rules`; check them actively.
- Block decoration that rebuilds the DOM from scratch (`innerHTML`, replacing
  `block.children`) instead of transforming the delivered DOM in place — losing
  Universal Editor instrumentation (`data-aue-*`) and re-creating `<picture>` /
  headings the backend already optimized
- Authored/CMS/query-index content or URL params written into the page without
  sanitization (`innerHTML`, `insertAdjacentHTML`) — note `dompurify` is often
  vendored in `scripts/`; check whether it's actually applied on that path
- Work that belongs in a later loading phase done eagerly: martech/analytics,
  third-party SDKs or large libraries (jQuery, pdf-lib) loaded from
  `scripts.js` / a block's top level instead of `delayed.js` or on interaction
  — this directly threatens the project's PageSpeed-100 requirement
- Layout thrash and unbounded listeners: scroll/resize/mutation handlers that
  read layout and write styles every event, observers or listeners never
  disconnected when a block is re-decorated
- Network calls with no error path or timeout (`fetch` of `query-index.json`,
  form/API endpoints), leaving a block blank or throwing during page load
- Hard-coded user-facing strings, locale-specific text, or environment-specific
  hosts/paths (violates the localization and no-hard-coded-environment rules)
- Accessibility regressions the DOM code introduces: interactive `div`/`span`
  with no role/keyboard handling, missing `alt`, focus not managed in
  modals/menus/carousels, heading levels skipped by generated markup
- Dead or half-wired code: helper modules a block never imports, a monolithic
  block that re-implements logic its own sibling modules already contain
- Block ↔ CSS/model contract drift: classes or cell positions the JS expects
  that the block's CSS or `models/*.json` field definitions don't provide
- Logic duplicated across blocks (and, in a fleet, across sites) that belongs
  in `scripts/utils.js`

A unit holds more than JS/TS: a directory's CSS, JSON, HTML and docs are grouped
with the code beside them. Check that they agree — classes the code adds versus
selectors that style them, config keys read versus defined, scripts or paths a
workflow or package.json refers to versus what exists. Never quote a credential
value in a finding; cite the key and line.

A per-file pass (`FILE_REVIEW.md`) already reviewed every file in this unit on
its own. Spend this pass on what only shows up when the unit's files are read
**together** — how they call each other, shared state, inconsistent handling of
the same concern across files, contract mismatches, data flow through the unit.
Don't go looking for single-file problems again; if you happen to see one the
file pass clearly missed, report it, but it isn't the goal here.

Rules:
- Anchor EVERY finding to a real `file` + `line` with the verbatim line as
  `snippet`. No anchor → don't report it.
- Do NOT re-report mechanical issues (raw `<img>`, `var`, `console.log`,
  dependency vulns) — those are already collected deterministically.
- Cap severity at `High`. Use `High` only when the code unambiguously shows it.
  If you're inferring or unsure, mark it `NEEDS_CONTEXT` in `confidence`.
- Do NOT invent issues to look thorough. A clean unit returns `findings: []`.
- The output must be valid JSON. Escape every backslash inside a string (a
  regex `/^\d+$/` is written `/^\\d+$/` in JSON), and cite lines by counting in
  the real file — `validate-ai-output.ts` rejects an anchor that is out of
  range or whose snippet is not on or near the cited line.

## Output (write to `.claude/cqa/units/<unitId>.findings.json`)
A single JSON object, no prose around it:
```json
{
  "unitId": "unit-007",
  "summary": "1-2 sentences: what this unit does (used by the holistic pass).",
  "findings": [
    {
      "category": "Unbounded sequential fetch loop",
      "dimension": "Performance",
      "severity": "Medium",
      "confidence": "CONFIRMED",
      "file": "src/lib/reviews/getReviewsForHotels.ts",
      "line": 18,
      "snippet": "for (const id of hotelIds) { results.push(await fetchReviews(id)); }",
      "description": "Sequential await inside a loop with no documented reason for ordering; should be Promise.all.",
      "suggestedFix": "Fetch all in parallel with Promise.all, or batch via an `in` filter if the API supports it."
    }
  ]
}
```
Always emit `summary` even if `findings` is empty.
