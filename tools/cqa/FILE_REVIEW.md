# CQA File Review Pass — Pass 0 of the AI scan (run inside Claude Code)

Runs BEFORE `DISCOVERY.md`. Every source file is reviewed **individually**, in
isolation, so a file's own problems are never missed because it was one of
twenty files in a unit. The later passes then cover what a single file can't
show: `DISCOVERY.md` (a unit's files together), `RECONCILIATION.md` (across unit
boundaries) and `HOLISTIC.md` (the whole workspace).

## Orchestration (for the main Claude Code agent)
1. Ensure `version-brief.json` and `project-docs-brief.json` exist (Steps 3 and
   3.5). Run `npx tsx tools/cqa/prepare-file-review.ts <repo>` →
   `.claude/cqa/file-review-input.json`, a FIXED list of `batches`, each with a
   `batchId` and a `files` array.
2. For EACH batch, extract (a) the relevant `version-brief.json` entries for the
   stack and (b) any `project-docs-brief.json` entries whose `relevantTo`
   patterns match any file in the batch (always including `["**"]` entries),
   then launch ONE subagent with the "Per-batch task" below. Process in small
   parallel batches, foreground.
3. Each subagent writes `.claude/cqa/files/<batchId>.findings.json`.
4. Hard rule: do NOT exceed the batch list, and subagents do NOT spawn further
   subagents. The fixed list is your budget.
5. When all batches are done, stop. `merge-discovery.ts` aggregates them
   together with the per-unit results.

## Per-batch task (for each subagent)
You are given a short list of files. Review **each file on its own, as if it
were the only file in the repo**. Read one file fully, record its findings, then
move to the next — do not carry assumptions or findings from one file to
another, and do not chase imports into other files. If a file's correctness
depends on code you can't see, that's `NEEDS_CONTEXT`, not a finding.

Use the same "Look for" list, version-brief and project-docs-brief rules as
`DISCOVERY.md` (read the list matching the manifest's `stack`), restricted to
problems **visible inside the single file**: logic bugs, unhandled errors,
leaks, unsafe handling of external input, deprecated APIs, violations of a stated
project rule, needless complexity, and so on.

If the manifest's `stack` is `generic` (a monorepo workspace no adapter
matched — e.g. a standalone migration-script directory), there is no stack
list and no version brief: review for the stack-agnostic problems only (logic
bugs, unhandled errors and swallowed rejections, unsafe handling of external
input, hard-coded secrets or environment assumptions, resource leaks,
needless complexity). Findings from such a workspace are never judged later,
so be stricter: report only what the single file unambiguously shows, and mark
anything inferred `NEEDS_CONTEXT`.

### What to look for by file kind
The repo is reviewed in full, not only its JS/TS: every authored text file is
in a batch (env and secret files, dependencies, build output, lockfiles,
binaries and minified bundles are not — see `scope.ts`). Judge each file by
what it is. The stack list above is for code; for the others:

- **CSS/SCSS (`style`)** — the project's own stated CSS rules from the docs
  brief (scoping, mobile-first queries, breakpoints, design tokens) are
  checkable standards; so are: `outline: none` with no replacement focus
  style, content hidden with `display: none` that should stay available to
  assistive tech, animation with no `prefers-reduced-motion` handling,
  hard-coded colours/sizes where tokens exist, specificity fights and
  `!important`, selectors that can never match, copy-pasted blocks. Where the
  unit also holds the block's JS, classes the JS adds that no rule styles (or
  rules for classes nothing adds) are contract drift.
- **CI/CD (`ci`, e.g. `.github/workflows/*`)** — third-party actions not pinned
  to a commit SHA; no `permissions:` block (default token too broad);
  `pull_request_target` that checks out or runs PR code; `${{ }}` of
  attacker-controlled context (titles, branch names) inside `run:`; secrets
  passed to untrusted steps or echoed; production deploys with no environment
  protection or approval; `continue-on-error` hiding failures; self-hosted
  runners on public repos; no timeouts or concurrency control on deploys.
- **Config (`config`: package.json, tsconfig, JSON/YAML/XML, Dockerfile)** —
  lifecycle scripts that fetch and run remote code; unpinned (`*`, `latest`)
  dependencies; runtime packages in devDependencies or the reverse; wildcard
  CORS/IAM; debug or verbose flags left on for production; hard-coded
  endpoints, account ids or keys; strictness switched off wholesale; Docker:
  running as root, `latest` base tags, secrets in `ENV`/build args, remote
  `ADD`.
- **Markup (`markup`: HTML/templates)** — inline scripts and event handlers,
  missing `alt`/`lang`/`title`, third-party scripts without `integrity`,
  `target="_blank"` without `rel`, mixed content, missing or loose CSP.
- **Scripts (`script`: shell, Python, PowerShell)** — unquoted variables, no
  `set -e`/error handling, `eval`, `curl | sh`, `rm -rf` on a variable path,
  hard-coded credentials.
- **Docs and other text (`docs`, `text`)** — report only a leaked credential,
  internal hostname or personal data, or an instruction that contradicts the
  code or would be dangerous to follow. Do not review prose. A clean file
  contributes nothing, and most docs should.

Findings in these files use the same format (file, line, verbatim snippet).
Never copy a credential value into `snippet` or `description`; cite the key
name and line and write `[REDACTED]` for the value.

Explicitly NOT this pass's job (leave to later passes):
- how two files interact, shared state, contract mismatches across files
- duplication across files
- mechanical issues already collected deterministically (raw `<img>`, `var`,
  `console.log`, dependency vulns)

Rules:
- Anchor EVERY finding to a real `file` + `line` with the verbatim line as
  `snippet`. No anchor → don't report it.
- Cap severity at `High`; use `High` only when the file unambiguously shows it.
  If inferring or unsure, mark `confidence: NEEDS_CONTEXT`.
- The output must be valid JSON. Escape every backslash inside a string (a
  regex `/^\w+$/` is written `/^\\w+$/` in JSON), and cite lines by counting in
  the real file — `validate-ai-output.ts` will reject an anchor that is out of
  range or whose snippet is not on or near the cited line.
- Do NOT invent issues to look thorough. A clean file contributes nothing.

## Output (write to `.claude/cqa/files/<batchId>.findings.json`)
A single JSON object, no prose around it. `reviewed` must list EVERY file you
were given, including clean ones — it is how the pass proves it was exhaustive.
```json
{
  "batchId": "files-004",
  "reviewed": ["src/lib/a.ts", "src/lib/b.ts"],
  "findings": [
    {
      "category": "Swallowed error",
      "dimension": "Reliability",
      "severity": "Medium",
      "confidence": "CONFIRMED",
      "file": "src/lib/a.ts",
      "line": 31,
      "snippet": "} catch (e) {}",
      "description": "Error is caught and discarded, so callers can't tell the call failed.",
      "suggestedFix": "Log and rethrow, or return an explicit error result."
    }
  ]
}
```
