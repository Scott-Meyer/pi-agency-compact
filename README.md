# pi-agency-compact

Compaction and working-memory capabilities for Pi that belong to the agent.

Stock Pi compaction treats context as something done *to* the agent behind its back: a cold summarizer reads truncated 2,000-char tool outputs (missing the prompt cache), appends `<read-files>` and `<modified-files>` cumulatively forever without pruning, and has to hoard everything because once a turn is compacted, the agent can never see it again.

`pi-agency-compact` optimizes for the common case — **automatic compaction happens on its own** — while giving the agent real tools over its own working context and session history:

- **Warm-prefix self-handoff on auto-compaction, `/compact`, and `/tree` branch summarization:** instead of cold-serializing into a separate prompt, the live session writes its own handoff on the existing cached conversation prefix (fast, cache-friendly, with full visibility into tool outputs). Falls back cleanly to a non-hoarding serialized summary on overflow or non-live branches.
- **No unbounded file-list hoarding:** drops deterministic `<read-files>` / `<modified-files>` dumping and append-only summary bloat. Keeps a living handoff plus a compact, bounded `<earlier-session>` index of compacted eras (one line per era, rolling up old ones past 12).
- **Lossless on-demand `recall`:** Pi never deletes raw entries from the session JSONL branch. The agent can search earlier compacted turns, read specific turns or entries verbatim, or list touched files for any span only when it actually wants them.
- **Active `context` capabilities:** the agent can inspect what's taking up its context window, non-destructively collapse or omit a heavy entry via Pi's native `context_edit` (with automatic `toolCall`/`toolResult` pair safety), or write a voluntary compaction checkpoint at a clean phase break.

## What the agent gets

Two tools: `recall` and `context`.

| Tool | What it does |
|---|---|
| `recall()` | Show the session's compacted era map and active turn range |
| `recall({ query, regex?, scope?, role?, limit? })` | Search earlier messages and tool outputs (including compacted/edited turns) |
| `recall({ from, to })` or `recall({ entry_id })` | Read earlier turns or a single entry verbatim |
| `recall({ files: true, from?, to?, scope? })` | List files read, edited, or written on demand, newest-touched first |
| `context()` / `context({ action: "inspect" })` | Show token usage, window %, active edits, and largest entries in context |
| `context({ action: "edit", target_id, replacement })` | Collapse an entry to a concise note or omit (`null`) it non-destructively via `context_edit` |
| `context({ action: "compact", summary, era?, keep_from_turn? })` | Write a voluntary compaction checkpoint at the end of the turn |

## What you get

- Better, cheaper, faster automatic compactions with zero configuration — even if the agent never calls `context` proactively.
- Brief notifications on compaction showing the mode (`warm`, `fallback`, or `self`), prompt-cache read %, and before/after summary size.
- `/context` to inspect active usage, heaviest entries, active edits, and latest compaction stats.
- `/context eras` to view the session's compacted eras.

## Pairs with `pi-follow-through`

`pi-follow-through` (`goal`) holds durable intent, waking, and notebooks across compactions. `pi-agency-compact` owns compaction quality, active context tidying, and recalling earlier session history. They don't overlap and work naturally together.

## Install

```
pi install npm:@scottmeyer/pi-agency-compact
```

Or from GitHub: `pi install git:github.com/Scott-Meyer/pi-agency-compact`. For local development, add your checkout path to `packages` in `~/.pi/agent/settings.json`, or test isolated with:

```
pi -ne -e ./extensions/compact.ts
```

## License

MIT
