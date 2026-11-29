# Context7 in CQA — architecture

Context7 gives the **version brief** (`VERSION_BRIEF.md`) current API notes for
the packages a project uses, so the AI review checks code against today's
docs instead of training data. It is an enrichment: a run never depends on it.

## Pieces

| Piece | File | Role |
|---|---|---|
| MCP server declaration | `.mcp.json` | Tells Claude Code to connect to `https://mcp.context7.com/mcp` (HTTP) when the plugin is enabled |
| Header helper | `tools/cqa/context7-headers.js` | Run by Claude Code on each connection; prints the `Authorization` header if a key exists, else `{}` |
| Consumer | `commands/run-cqa.md` Step 3, `VERSION_BRIEF.md` | Calls the `resolve-library-id` and `query-docs` tools, writes `.claude/cqa/version-brief.json` |
| Fallback | `VERSION_BRIEF.md` | Context7 unavailable → writes `"currentApiNotes": "unavailable — Context7 lookup failed"` per package; the file is always written |

## Flow

```
/cqa:run-cqa (in the target project, e.g. dotcomV2)
   │
   ├─ Claude Code starts the plugin's MCP servers
   │     .mcp.json → http server "context7"
   │     headersHelper: node "${CLAUDE_PLUGIN_ROOT}/tools/cqa/context7-headers.js"
   │        key found  → {"Authorization": "Bearer …"}
   │        no key     → {}   (exit 0; unauthenticated, free tier)
   │
   ├─ Step 3: for each package in manifest.json detectedVersions that the
   │          adapter lists (≤4 per stack, 2 calls each)
   │     resolve-library-id → query-docs → version-brief.json
   │
   └─ Discovery / judgment read version-brief.json as grounding
```

In fleet mode the brief is built once at the root (one lookup per distinct
package across the fleet) and copied into every matched workspace.

## Why the helper path uses `${CLAUDE_PLUGIN_ROOT}`

The helper runs in the *session's* environment, not necessarily the plugin
directory. v1.2.0 shipped `node tools/cqa/context7-headers.js` (relative), which
only resolved when the current folder was the plugin itself. From any other
project node could not find the script, the server failed to start, and the
plugin's Connectors tab showed Context7 as "Not added". v1.2.1 uses
`${CLAUDE_PLUGIN_ROOT}`, which Claude Code substitutes with the plugin's install
directory; Claude Code's docs list `headersHelper` among the fields it applies
to. Verified: with the plugin loaded via `--plugin-dir`, `claude mcp list` run
from an unrelated folder reports `context7 … ✔ Connected`.

## API key

Optional. Without one, Context7 works at the free-tier rate limit, which a run
stays well under (at most ~8 calls). The helper reads, in order,
`CONTEXT7_API_KEY` from the environment, then `.env.local`, then `.env` at the
plugin root. Per Claude Code's docs (not tested here), credential-looking
environment variables are stripped from a plugin helper's environment, and an
installed plugin's directory is replaced on update. So the key is only practical
when running from a clone via `claude --plugin-dir`. See the FAQ in
[`PIPELINE.md`](PIPELINE.md).

## Failure modes

| Symptom | Cause | Effect |
|---|---|---|
| Server not connected | Helper script not found, helper errors, or 10 s helper timeout | Version brief falls back to "unavailable" entries; run continues |
| Rate-limited / 4xx | Free-tier limit reached | Same fallback for the affected packages |
| `CONTEXT7_API_KEY not set` on stderr | Expected with no key | Informational only |

Check the connection from any folder:

```
claude mcp list
```

A user-level Context7 (for example the `context7@claude-plugins-official`
plugin) can coexist; the version brief uses whichever Context7 tools the
session exposes. Disclose in the report when the brief is all "unavailable".
