# Context and compaction that belong to the agent

## Why

Stock Pi compaction treats context as something that happens *to* the agent behind its back:

- A separate, cold summarizer call reads a flattened text transcript with tool outputs chopped to 2,000 characters, missing the prompt cache and losing nuance.
- The update prompt instructs the model to preserve all previous items and decisions, so summaries drift into append-only archives.
- Pi deterministically appends `<read-files>` and `<modified-files>` cumulatively across every compaction, with no cap or pruning. In real long-lived sessions, raw file paths grow to 400–650 entries and 40–80% of the entire compaction summary, distorting salience and eating the context floor.
- Worse, compaction *has* to hoard everything because once a turn is compacted, the agent has no way to look back at it — even though Pi keeps the entire raw session branch on disk.

This extension starts from a different idea: **give the agent capabilities over its own working memory and session history, and make automatic compaction genuinely good by default.**

Auto-compaction is not an edge case. When an agent is focused on real work, it won't constantly watch its token meter, so auto-compaction *will* be the common path. If the baseline auto-compaction experience isn't dramatically better on its own, the extension doesn't earn its keep. And once auto-compaction works cleanly with recall, giving the agent direct tools over its context lets it do smart, emergent things we didn't have to script.

## Principles

- **Optimize for the common case (auto-compaction).** Even if the agent never calls a proactive compaction tool once, automatic compaction should be fast, cache-friendly, bounded, and high-signal.
- **Don't hoard what stays reachable.** Because the raw session log never disappears, compaction summaries don't need 600 stale paths or completed tasks from yesterday. Keep what steers the work *now*, plus a tiny index of earlier eras so the agent knows what exists to look up.
- **The agent that lived the conversation writes the best handoff.** On threshold and manual compactions, ask the live cached conversation to write its own handoff instead of cold-serializing to a stranger.
- **Capabilities, not rules.** Tool descriptions explain what the tools do, why they exist, and real tradeoffs (like prompt-cache invalidation when editing earlier turns), then trust the agent's judgment.
- **Compose with other extensions.** Don't duplicate `pi-follow-through` (`goal`): goals hold durable intent and waking; `pi-agency-compact` owns compaction quality, active context management, and session recall.

## What changes automatically

Every threshold or manual (`/compact`) compaction:
1. **Warm-prefix self-handoff:** sends one handoff prompt on the live session's warm prefix (preserving system prompt, tools, thinking settings, and session routing for prompt-cache reuse) so the agent writes its own handoff with full tool-output context. Falls back cleanly to a clean serialized summarizer on `overflow` or if the warm call can't complete.
2. **Living handoff, no file-list dump:** no `<read-files>` / `<modified-files>` appended. Relevant paths belong inline where they mean something. Completed or superseded work compresses away rather than piling up forever.
3. **Bounded era index:** appends a tiny `<earlier-session>` map (one short line per compacted era with stable 1-based turn numbers, rolling up very old eras once past 12) and notes that `recall` can search or read back any earlier turn or touched file list on demand.

## What the agent gets

Two tools:

- **`recall`** — look back into this session's full raw branch (including compacted or edited turns):
  - No arguments: show the session's era map and active turn range.
  - `query` (+ optional `regex`, `scope`, `role`, `limit`): search messages and tool outputs, returning turn numbers, entry IDs, status (`compacted` / `active`), and bounded excerpts.
  - `from` / `to` or `entry_id` (+ optional `include_tool_results`, `max_chars`): read earlier turns or a single entry verbatim.
  - `files: true` (+ optional `from` / `to` / `scope`): list files read, edited, or written on demand, with which turns touched each file.

- **`context`** — see and shape your active working context:
  - No arguments (or `action: "inspect"`): show token usage, window %, active/compacted turn counts, active edits, and the largest entries currently in context (with entry IDs, turn numbers, roles, sizes, and previews).
  - `action: "edit"` (`target_id`, optional `replacement`): non-destructively collapse or omit an entry in future model requests using Pi's native `context_edit` (raw history stays intact for `recall`). Protects `toolCall`/`toolResult` pairing so edits never cause provider validation errors.
  - `action: "compact"` (`summary`, optional `era`, optional `keep_from_turn` / `keep_from_entry_id`): write your own compaction checkpoint right now via Pi's native `compaction` boundary draft, choosing what stays verbatim.

## What the user gets

- `/context` shows live context usage, biggest items in context, active edits, and compacted eras (including warm-cache stats from the last compaction).
- `/context eras` shows the full compacted era history.
- Brief, factual notifications when compaction runs (e.g. mode, cache-read %, and token count).
