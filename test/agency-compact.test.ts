import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	appendEra,
	assembleBranchSummary,
	assembleCompactionSummary,
	BRANCH_SUMMARY_PREAMBLE,
	buildFallbackBranchHandoffPrompt,
	buildFallbackHandoffPrompt,
	buildWarmBranchHandoffPrompt,
	buildWarmHandoffPrompt,
	clipOneLine,
	computeCompactionSpan,
	extractPriorEras,
	formatEraRange,
	parseHandoffOutput,
	type AgencyCompactionDetails,
	type EraRecord,
} from "../extensions/handoff.ts";
import {
	analyzeCutPoint,
	findTurnNumberForEntry,
	indexBranch,
	inspectActiveContext,
	listTouchedFiles,
	readTurns,
	resolveCutPoint,
	searchHistory,
	validateContextEdit,
	type BranchEntry,
} from "../extensions/history.ts";

function sampleBranchWithCompactionAndEdit(): BranchEntry[] {
	return [
		{ id: "sys0", type: "message", message: { role: "system", content: "system prompt" } },
		{ id: "u1", type: "message", timestamp: "2026-12-30T10:00:00Z", message: { role: "user", content: "Investigate auth timeout bug" } },
		{
			id: "a1",
			type: "message",
			timestamp: "2026-12-30T10:00:05Z",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "Reading auth.ts to check timeout handling." },
					{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "src/auth.ts" } },
				],
			},
		},
		{
			id: "tr1",
			type: "message",
			timestamp: "2026-12-30T10:00:06Z",
			message: {
				role: "toolResult",
				toolCallId: "tc1",
				toolName: "read",
				content: [{ type: "text", text: "export const TIMEOUT_MS = 4200; // magic sentinel ERR_AUTH_4200" }],
			},
		},
		{ id: "u2", type: "message", timestamp: "2026-12-30T10:05:00Z", message: { role: "user", content: "Now patch retry logic" } },
		{
			id: "a2",
			type: "message",
			timestamp: "2026-12-30T10:05:10Z",
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "tc2", name: "edit", arguments: { path: "src/auth.ts" } },
					{ type: "toolCall", id: "tc3", name: "write", arguments: { path: "src/retry.ts" } },
				],
			},
		},
		{
			id: "tr2",
			type: "message",
			timestamp: "2026-12-30T10:05:11Z",
			message: { role: "toolResult", toolCallId: "tc2", toolName: "edit", content: [{ type: "text", text: "Edited src/auth.ts" }] },
		},
		{
			id: "tr3",
			type: "message",
			timestamp: "2026-12-30T10:05:12Z",
			message: {
				role: "toolResult",
				toolCallId: "tc3",
				toolName: "write",
				content: [{ type: "text", text: "HUGE_BUILD_LOG ".repeat(400) }],
				nestedCalls: { calls: [{ name: "read", arguments: { path: "src/config.ts" } }] },
			},
		},
		{
			id: "cmp1",
			type: "compaction",
			timestamp: "2026-12-30T10:06:00Z",
			firstKeptEntryId: "u2",
			tokensBefore: 180000,
			summary: "Working on auth timeout & retry patch.",
			fromHook: true,
			details: {
				version: 1,
				mode: "warm",
				compactedTurns: { from: 1, to: 1 },
				era: { fromTurn: 1, toTurn: 1, summary: "Investigated auth timeout bug", mode: "warm", timestamp: "2026-12-30T10:06:00Z" },
				eras: [{ fromTurn: 1, toTurn: 1, summary: "Investigated auth timeout bug", mode: "warm", timestamp: "2026-12-30T10:06:00Z" }],
			} satisfies AgencyCompactionDetails,
		},
		{
			id: "ce1",
			type: "context_edit",
			timestamp: "2026-12-30T10:07:00Z",
			targetId: "tr3",
			replacement: { content: "[Collapsed build log: wrote src/retry.ts cleanly]" },
		},
		{ id: "u3", type: "message", timestamp: "2026-12-30T10:08:00Z", message: { role: "user", content: "Run tests" } },
	];
}

describe("history indexing and recall promises", () => {
	it("keeps stable 1-based turn numbers across compaction and lets recall search & read compacted turns verbatim", () => {
		const index = indexBranch(sampleBranchWithCompactionAndEdit());
		assert.equal(index.turns.length, 3);
		assert.deepEqual(index.compactedTurnRange, { from: 1, to: 1 });
		assert.deepEqual(index.activeTurnRange, { from: 2, to: 3 });

		// Search finds sentinel inside compacted Turn #1
		const found = searchHistory(index, "ERR_AUTH_4200", { scope: "compacted" });
		assert.equal(found.totalMatches, 1);
		assert.equal(found.matches[0].turnNumber, 1);
		assert.equal(found.matches[0].entryId, "tr1");
		assert.equal(found.matches[0].status, "compacted");

		// Reading Turn #1 returns original verbatim content even after compaction
		const read = readTurns(index, { from: 1, to: 1 });
		assert.deepEqual(read.turnsShown, [1]);
		assert.match(read.text, /ERR_AUTH_4200/);

		// Reading edited entry tr3 returns original raw text, while active context reflects the collapsed replacement
		const rawEntry = readTurns(index, { entryId: "tr3" });
		assert.match(rawEntry.text, /HUGE_BUILD_LOG/);
		const inspected = inspectActiveContext(index);
		const tr3Active = inspected.largestEntries.find((e) => e.id === "tr3");
		assert.ok(tr3Active);
		assert.equal(tr3Active.editState, "replaced");
		assert.ok(tr3Active.tokens < 30);
	});

	it("lists touched files on demand including codemode nestedCalls, newest-touched first", () => {
		const index = indexBranch(sampleBranchWithCompactionAndEdit());
		const all = listTouchedFiles(index);
		assert.equal(all.totalFiles, 3);
		assert.deepEqual(
			all.modified.map((f) => f.path),
			["src/auth.ts", "src/retry.ts"],
		);
		assert.deepEqual(
			all.readOnly.map((f) => f.path),
			["src/config.ts"],
		);

		const compactedOnly = listTouchedFiles(index, { scope: "compacted" });
		assert.equal(compactedOnly.totalFiles, 1);
		assert.equal(compactedOnly.readOnly[0].path, "src/auth.ts");
	});
});

describe("pair-safe context_edit and cut-point validation", () => {
	it("protects toolCall/toolResult pairing while allowing safe collapse or whole-step omission", () => {
		const index = indexBranch(sampleBranchWithCompactionAndEdit());

		// Refuses omitting a toolResult whose assistant toolCall is active
		const omitResult = validateContextEdit(index, "tr2", null);
		assert.equal(omitResult.ok, false);

		// Allows replacing a toolResult with a short note
		const collapseResult = validateContextEdit(index, "tr2", "[ok]");
		assert.equal(collapseResult.ok, true);
		assert.equal(collapseResult.drafts.length, 1);

		// Refuses replacing a tool-calling assistant with plain text (would orphan tr2/tr3)
		const replaceAsst = validateContextEdit(index, "a2", "did edits");
		assert.equal(replaceAsst.ok, false);

		// Omitting the tool-calling assistant pairs its active toolResults atomically
		const omitAsst = validateContextEdit(index, "a2", null);
		assert.equal(omitAsst.ok, true);
		assert.deepEqual(omitAsst.pairedToolResultIds.sort(), ["tr2", "tr3"]);
		assert.equal(omitAsst.drafts.length, 3);
	});

	it("never accepts a toolResult as a compaction cut point", () => {
		const index = indexBranch(sampleBranchWithCompactionAndEdit());
		assert.equal(resolveCutPoint(index, { keepFromEntryId: "tr2" }).ok, false);
		const valid = resolveCutPoint(index, { keepFromTurn: 3 });
		assert.equal(valid.ok, true);
		if (valid.ok) assert.equal(valid.entryId, "u3");
	});

	it("resolves non-message custom entries (like firstKeptEntryId) to the turn at or after them", () => {
		const branch: BranchEntry[] = [
			{ type: "message", id: "u1", message: { role: "user", content: "Turn 1" } },
			{ type: "message", id: "a1", message: { role: "assistant", content: [{ type: "text", text: "Reply 1" }] } },
			{ type: "custom", id: "c_between", customType: "threadroom.participation.v1" },
			{ type: "message", id: "u2", message: { role: "user", content: "Turn 2" } },
			{ type: "message", id: "a2", message: { role: "assistant", content: [{ type: "text", text: "Reply 2" }] } },
		];
		const index = indexBranch(branch);
		assert.equal(findTurnNumberForEntry(index, "c_between"), 2);
	});
});

describe("handoff era index and legacy migration", () => {
	it("extracts <era>, strips legacy file lists on migration, and never duplicates <earlier-session>", () => {
		const parsed = parseHandoffOutput("Active work on retries.\n\n<era>Patched auth retry loop</era>", "fallback");
		assert.equal(parsed.body, "Active work on retries.");
		assert.equal(parsed.eraLabel, "Patched auth retry loop");

		const legacyEras = extractPriorEras(
			{
				id: "old",
				branchIndex: 0,
				summary: "## Goal\nOld task\n\n<read-files>\na.ts\nb.ts\n</read-files>",
				summaryTokens: 20,
				fromHook: false,
			},
			10,
		);
		assert.equal(legacyEras.length, 1);
		assert.equal(legacyEras[0].fromTurn, 1);
		assert.equal(legacyEras[0].toTurn, 9);

		const assembled = assembleCompactionSummary(parsed.body, legacyEras);
		assert.equal(assembled.match(/<earlier-session>/g)?.length, 1);

		const fallbackPrompt = buildFallbackHandoffPrompt({
			conversationText: "[User]: hi",
			previousSummary: `${assembled}\n\n<read-files>\nfoo.ts\n</read-files>`,
			compactedFromTurn: 10,
			compactedToTurn: 12,
		});
		assert.ok(!fallbackPrompt.includes("<read-files>"));
		assert.ok(!fallbackPrompt.includes("<earlier-session>"));
	});

	it("extracts trailing <era> without letting inline `<era>` mentions in prose truncate the body", () => {
		const raw = [
			"## Summary",
			"- `extensions/handoff.ts` — pure warm-prefix prompts, `<era>` parser, and bounded era map.",
			"- `extensions/compact.ts` — thin Pi wiring.",
			"",
			"<era>Built pi-agency-compact with warm self-handoff</era>",
		].join("\n");
		const parsed = parseHandoffOutput(raw, "fallback");
		assert.ok(parsed.body.includes("`<era>` parser"));
		assert.ok(parsed.body.includes("thin Pi wiring."));
		assert.equal(parsed.eraLabel, "Built pi-agency-compact with warm self-handoff");

		// Also handles `<era>` mentioned inside the trailing `<era>...</era>` label itself.
		const nestedEraMention = parseHandoffOutput(
			"Body discussing `<era>` tags.\n\n<era>Session note about `<era>` tag handling</era>",
			"fallback",
		);
		assert.equal(nestedEraMention.body, "Body discussing `<era>` tags.");
		assert.equal(nestedEraMention.eraLabel, "Session note about `<era>` tag handling");

		// Also handles body mentioning `<era>` with no trailing tag at all.
		const noTag = parseHandoffOutput("Discussed `<era>` tag handling in detail.", "fallback label");
		assert.equal(noTag.body, "Discussed `<era>` tag handling in detail.");
		assert.equal(noTag.eraLabel, "fallback label");
	});

	it("reports mid-turn split cuts honestly and advances subsequent eras without skipping the rest of the split turn", () => {
		const branch: BranchEntry[] = [
			{ type: "message", id: "u1", message: { role: "user", content: "Turn 1" } },
			{ type: "message", id: "a1", message: { role: "assistant", content: [{ type: "text", text: "Reply 1" }] } },
			{ type: "message", id: "u2", message: { role: "user", content: "Long turn 2" } },
			{ type: "message", id: "a2_early", message: { role: "assistant", content: [{ type: "text", text: "Early step" }] } },
			{ type: "custom", id: "c_mid", customType: "threadroom.participation.v1" },
			{ type: "message", id: "a2_late", message: { role: "assistant", content: [{ type: "text", text: "Late step" }] } },
			{ type: "compaction", id: "cmp1", firstKeptEntryId: "c_mid", summary: "Handoff 1", fromHook: true },
			{ type: "message", id: "u3", message: { role: "user", content: "Turn 3" } },
			{ type: "message", id: "a3", message: { role: "assistant", content: [{ type: "text", text: "Reply 3" }] } },
		];
		const index = indexBranch(branch);
		assert.equal(index.splitTurnNumber, 2);
		assert.deepEqual(index.compactedTurnRange, { from: 1, to: 1 });
		assert.deepEqual(index.activeTurnRange, { from: 2, to: 3 });

		const cut = analyzeCutPoint(index, "c_mid");
		assert.deepEqual(cut, { keptFromTurn: 2, isSplitTurn: true });

		const span1 = computeCompactionSpan(index, [], "c_mid");
		assert.deepEqual(span1, {
			keptFromTurn: 2,
			isSplitTurn: true,
			compactedFromTurn: 1,
			compactedToTurn: 2,
			partialEndTurn: true,
		});
		assert.equal(formatEraRange({ fromTurn: 1, toTurn: 2, partialEndTurn: true }), "Turns 1–2 (partial)");

		const prompt = buildWarmHandoffPrompt({
			compactedFromTurn: 2,
			compactedToTurn: 2,
			keptFromTurn: 2,
			isSplitTurn: true,
			hasActivePreviousSummary: true,
		});
		assert.ok(prompt.includes("early part of Turn #2"));
		assert.ok(prompt.includes("rather than the kept turns right after"));

		// Next compaction cutting cleanly at Turn 3 should start at Turn 2 (to cover the kept remainder of Turn 2).
		const priorEras: EraRecord[] = [
			{ fromTurn: 1, toTurn: 2, partialEndTurn: true, summary: "Part 1", mode: "warm", timestamp: "2026-12-30T10:00:00Z" },
		];
		const span2 = computeCompactionSpan(index, priorEras, "u3");
		assert.deepEqual(span2, {
			keptFromTurn: 3,
			isSplitTurn: false,
			compactedFromTurn: 2,
			compactedToTurn: 2,
			partialEndTurn: false,
		});
	});

	it("clips long era labels cleanly on word boundaries instead of mid-word", () => {
		const raw =
			"Removed Beads from Pi, audited post-compaction session log start-to-stop, verified Gemini 95.4% warm cache hits, and added split-turn era/prompt reporting";
		const clipped = clipOneLine(raw, 140);
		assert.ok(clipped.endsWith("…"));
		assert.ok(clipped.length <= 140);
		assert.ok(!clipped.endsWith("era/p…"), `Should not cut mid-word, got: ${clipped}`);
		assert.equal(
			clipped,
			"Removed Beads from Pi, audited post-compaction session log start-to-stop, verified Gemini 95.4% warm cache hits, and added split-turn…",
		);
	});

	it("builds clean non-hoarding /tree branch summaries and honors replaceInstructions", () => {
		const warmPrompt = buildWarmBranchHandoffPrompt({ fromTurn: 4, toTurn: 6, customInstructions: "Keep the perf numbers" });
		assert.ok(warmPrompt.includes("Turns #4–#6"));
		assert.ok(warmPrompt.includes("Keep the perf numbers"));
		assert.ok(warmPrompt.includes("Don't dump an exhaustive list"));

		const replacedFallback = buildFallbackBranchHandoffPrompt({
			conversationText: "User: test",
			customInstructions: "Custom one-sentence summary only.",
			replaceInstructions: true,
		});
		assert.ok(replacedFallback.includes("Custom one-sentence summary only."));
		assert.ok(!replacedFallback.includes("Carry forward what actually helps"));

		const assembled = assembleBranchSummary(
			"Explored SQLite indexing; ruled out FTS5.\n\n<read-files>\nfoo.ts\n</read-files>",
		);
		assert.ok(assembled.startsWith(BRANCH_SUMMARY_PREAMBLE));
		assert.ok(!assembled.includes("<read-files>"));
		// Idempotent preamble when already present
		assert.equal(assembleBranchSummary(assembled), assembled);
	});

	it("rolls up oldest eras once past 12 so the index stays bounded forever", () => {
		let eras: EraRecord[] = [];
		for (let i = 0; i < 20; i++) {
			eras = appendEra(eras, {
				fromTurn: i * 5 + 1,
				toTurn: (i + 1) * 5,
				summary: `Era ${i + 1}`,
				mode: "warm",
				timestamp: "2026-12-30T10:00:00Z",
			});
		}
		assert.equal(eras.length, 12);
		assert.equal(eras[0].fromTurn, 1);
		assert.equal(eras[0].toTurn, 45);
		assert.equal(eras[0].rolledUpCount, 9);
		assert.equal(eras[11].summary, "Era 20");
	});
});
