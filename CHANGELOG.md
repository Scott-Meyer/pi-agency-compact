# Changelog

## 0.1.0

- Initial release.
- Replaces stock compaction (`session_before_compact`) and `/tree` branch summarization (`session_before_tree`) with warm-prefix self-handoff (reusing the live prompt cache on threshold compactions, `/compact`, and live `/tree` branch leaves, falling back cleanly to serialized summarization on overflow or non-live branches).
- Removes unbounded `<read-files>` / `<modified-files>` dumping and append-only summary hoarding in favor of a living handoff plus a compact, bounded era index.
- Adds `recall` tool to search earlier session turns, read turns or specific entries verbatim, and list touched files on demand.
- Adds `context` tool to inspect active working context, collapse or omit heavy entries via native `context_edit` drafts, and write voluntary self-authored compaction checkpoints.
- Adds `/context` command for inspecting active context usage, edits, and compacted eras.
