# pi-agency-compact: technical notes

Target: Pi 1.8.x. Two pure modules with zero Pi runtime imports plus one thin Pi wiring module:

- `extensions/history.ts` — Indexes a raw session branch (`SessionEntry[]`) into stable 1-based turns, tracks active vs. compacted vs. `context_edit`-modified entries, provides search, turn reading, on-demand file-ops extraction, context inspection, cut-point resolution, and pair-safe `context_edit` validation.
- `extensions/handoff.ts` — Builds warm-prefix and fallback handoff prompts, parses optional `<era>...</era>` labels, manages the bounded era index (up to 12 individual eras before rolling older ones into one line), and encodes/decodes `AgencyCompactionDetails`.
- `extensions/compact.ts` — Wires `session_before_compact`, `turn_end`, `recall`, `context`, and `/context` into Pi.

## Stable turn numbering

Pi's session branch (`ctx.sessionManager.getBranch()`) is append-only. Compactions and `context_edit` entries append at the tail and never delete or rewrite earlier entries. Numbering conversation turns 1..N from the raw branch means turn `#12` is always the same turn before and after compaction, so era ranges (`Turns 1–18`) and `recall({ from: 12, to: 15 })` remain stable for the entire life of the session.

## Warm-prefix compaction & prompt cache hits

In `@earendil-works/pi-ai` (notably `anthropic-messages.js`), prompt-cache keys depend on:
- `model`, `system`, `tools`, `thinking` / `reasoning`, `betas`, and the message prefix;
- `cacheRetention: "none"` omits `cache_control` breakpoints entirely, which prevents cache reads on Anthropic.

Therefore, on `reason !== "overflow"` when the projected transcript starts with a `role: "system"` message and fits below the context window:
1. Convert `ctx.sessionManager.buildSessionProjection().messages` via `convertToLlm()` — this preserves the leading `system` message (with its exact sections and tool declarations) and any mid-conversation system patches byte-for-byte.
2. Append one `user` message containing the warm handoff prompt (referencing the turn number where the kept recent tail begins).
3. Call `ctx.modelRegistry.streamSimple(model, { messages }, { signal, sessionId: ctx.sessionManager.getSessionId(), reasoning: currentThinkingLevel, maxTokens })` — omitting `cacheRetention` so the session's normal cache breakpoints remain active and the request reads the existing prefix from cache.
4. Validate the response: non-empty text, not aborted/error/length, no `toolCall` blocks. If anything fails (overflow, tool call, error), fall back cleanly to the serialized summarizer (`cacheRetention: "none"`).

## Pair-safe `context_edit`

Providers reject transcripts with orphaned `toolResult` messages (a `toolResult` whose matching `toolCall` was removed) or dangling `toolCall`s without results.

- Replacing a `toolResult` with a short string (`replacement: "[Collapsed 40KB log: ...]"`) keeps the `toolCall`/`toolResult` pair intact and works on every provider.
- Omitting (`replacement: null`) a `toolResult` whose parent assistant `toolCall` is still active is refused with a clear explanation pointing to string replacement or omitting the parent assistant entry.
- Omitting an `assistant` entry that contains `toolCall` blocks automatically pairs all of its active `toolResult` entry IDs into the same `turn_end` draft batch and reports every entry ID that will be omitted.

## Voluntary compaction (`context({ action: "compact" })`)

Queued during the tool call and committed in `turn_end` as a native `{ type: "compaction", ... }` boundary draft. If the agent does not specify `keep_from_turn` or `keep_from_entry_id`, `firstKeptEntryId` defaults to the current turn's `event.messageEntryId` (the assistant message that invoked `context`), so the tool call and its confirmation `toolResult` remain verbatim right after the new compaction checkpoint with valid turn structure.

## Testing

- Automated tests in `test/` use `node --experimental-strip-types --test` (no extra test framework dependencies) and assert behavioral promises of `history.ts` and `handoff.ts`.
- Real-use verification runs `pi -ne -e ./extensions/compact.ts` against a real model to confirm:
  1. Warm-prefix compaction actually achieves `usage.cacheRead > 0` on live provider traffic.
  2. Post-compaction `recall` finds and reads back earlier compacted turns and on-demand touched files.
  3. `context` inspect, `context` edit (`context_edit`), and voluntary `context` compact work cleanly across turns without provider errors.
