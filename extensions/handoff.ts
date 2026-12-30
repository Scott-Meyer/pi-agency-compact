/**
 * Pure handoff prompts, era-index management, and compaction details codec.
 *
 * No Pi runtime imports.
 */
import { analyzeCutPoint, type BranchIndex, type IndexedCompaction } from "./history.ts";

export type CompactionMode = "warm" | "fallback" | "self";

export interface EraRecord {
	fromTurn: number;
	toTurn: number;
	partialEndTurn?: boolean;
	summary: string;
	mode: CompactionMode;
	timestamp: string;
	rolledUpCount?: number;
}

export interface AgencyCompactionDetails {
	version: 1;
	mode: CompactionMode;
	era: EraRecord;
	eras: EraRecord[];
	compactedTurns: { from: number; to: number };
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	inputTokens?: number;
}

const MAX_INDIVIDUAL_ERAS = 12;
const EARLIER_BLOCK_RE = /\n*(?:---\n)?<earlier-session>[\s\S]*?<\/earlier-session>/g;
const TRAILING_ERA_TAG_RE = /(?:^|\n)[ \t]*<era>[ \t]*([^\n]*?)[ \t]*<\/era>[ \t]*$/i;
const LEADING_ERA_TAG_RE = /^[ \t]*<era>[ \t]*([^\n]*?)[ \t]*<\/era>[ \t]*(?:\n|$)/i;

export function isAgencyCompactionDetails(value: unknown): value is AgencyCompactionDetails {
	if (!value || typeof value !== "object") return false;
	const v = value as Record<string, unknown>;
	return v.version === 1 && Array.isArray(v.eras) && typeof v.mode === "string";
}

/**
 * Strip our appended `<earlier-session>` footer before feeding a previous summary
 * into a fallback summarizer so it never duplicates.
 */
export function stripEarlierSessionBlock(summary: string): string {
	return summary.replace(EARLIER_BLOCK_RE, "").trim();
}

/**
 * Extract prior era records from the latest previous compaction on the branch.
 * Gracefully synthesizes one era if migrating from a stock Pi compaction.
 */
export function extractPriorEras(latestCompaction: IndexedCompaction | undefined, firstNewTurn: number): EraRecord[] {
	if (!latestCompaction) return [];
	if (isAgencyCompactionDetails(latestCompaction.details)) {
		return latestCompaction.details.eras.map((e) => ({ ...e }));
	}
	// Legacy stock Pi compaction: represent it as a single concise prior era.
	const priorTo = Math.max(1, firstNewTurn - 1);
	const firstLine = firstUsefulLine(stripLegacyFileLists(latestCompaction.summary)) || "Earlier compacted work";
	return [
		{
			fromTurn: 1,
			toTurn: priorTo,
			summary: clipOneLine(firstLine, 120),
			mode: "fallback",
			timestamp: latestCompaction.timestamp ?? new Date().toISOString(),
		},
	];
}

/**
 * Strip stock Pi's `<read-files>` / `<modified-files>` blocks when migrating a legacy summary.
 */
export function stripLegacyFileLists(summary: string): string {
	return summary
		.replace(/\n*<read-files>[\s\S]*?<\/read-files>/g, "")
		.replace(/\n*<modified-files>[\s\S]*?<\/modified-files>/g, "")
		.trim();
}

/**
 * Append a new era and roll up the oldest entries if the list exceeds `MAX_INDIVIDUAL_ERAS`.
 */
export function appendEra(priorEras: readonly EraRecord[], nextEra: EraRecord): EraRecord[] {
	const merged = [...priorEras, nextEra];
	if (merged.length <= MAX_INDIVIDUAL_ERAS) return merged;

	const overflow = merged.length - MAX_INDIVIDUAL_ERAS + 1;
	const oldest = merged.slice(0, overflow);
	const kept = merged.slice(overflow);
	const rolledCount = oldest.reduce((sum, e) => sum + (e.rolledUpCount ?? 1), 0);

	const rollup: EraRecord = {
		fromTurn: oldest[0].fromTurn,
		toTurn: oldest[oldest.length - 1].toTurn,
		summary: `Earlier session history (${rolledCount} compacted eras; searchable with recall)`,
		mode: oldest[oldest.length - 1].mode,
		timestamp: oldest[oldest.length - 1].timestamp,
		rolledUpCount: rolledCount,
	};

	return [rollup, ...kept];
}

/**
 * Parse an optional standalone `<era>...</era>` one-liner from the end (or start) of model output.
 * Anchored to its own line so inline mentions like `` `<era>` `` inside prose never truncate the summary.
 */
export function parseHandoffOutput(rawText: string, fallbackEraLabel: string): { body: string; eraLabel: string } {
	const trimmed = rawText.trim();
	const trailingMatch = trimmed.match(TRAILING_ERA_TAG_RE);
	if (trailingMatch) {
		const body = trimmed.replace(TRAILING_ERA_TAG_RE, "").trim();
		const eraLabel = trailingMatch[1]?.trim()
			? clipOneLine(trailingMatch[1], 140)
			: clipOneLine(fallbackEraLabel, 140);
		return { body, eraLabel };
	}

	const leadingMatch = trimmed.match(LEADING_ERA_TAG_RE);
	if (leadingMatch) {
		const body = trimmed.replace(LEADING_ERA_TAG_RE, "").trim();
		const eraLabel = leadingMatch[1]?.trim()
			? clipOneLine(leadingMatch[1], 140)
			: clipOneLine(fallbackEraLabel, 140);
		return { body, eraLabel };
	}

	return {
		body: trimmed,
		eraLabel: clipOneLine(fallbackEraLabel, 140),
	};
}

/**
 * Derive a sensible 1-line era label when the model doesn't emit `<era>`.
 */
export function deriveFallbackEraLabel(index: BranchIndex, fromTurn: number, toTurn: number, body: string): string {
	const line = firstUsefulLine(body);
	if (line) return clipOneLine(line, 120);
	const firstTurn = index.turns.find((t) => t.number >= fromTurn && t.number <= toTurn && t.preview);
	if (firstTurn) return clipOneLine(firstTurn.preview, 120);
	return `Session work (turns ${fromTurn}–${toTurn})`;
}

/**
 * Compute the compacted turn span and split-turn state for a compaction cut point.
 */
export function computeCompactionSpan(
	index: BranchIndex,
	priorEras: readonly EraRecord[],
	firstKeptEntryId: string | undefined,
): {
	keptFromTurn?: number;
	isSplitTurn: boolean;
	compactedFromTurn: number;
	compactedToTurn: number;
	partialEndTurn: boolean;
} {
	const lastTurn = Math.max(1, index.turns.length);
	const { keptFromTurn, isSplitTurn } = analyzeCutPoint(index, firstKeptEntryId);
	const prevEra = priorEras.length > 0 ? priorEras[priorEras.length - 1] : undefined;
	const rawStart = prevEra ? (prevEra.partialEndTurn ? prevEra.toTurn : prevEra.toTurn + 1) : 1;
	const compactedFromTurn = Math.min(Math.max(1, rawStart), lastTurn);

	let compactedToTurn: number;
	let partialEndTurn = false;
	if (keptFromTurn !== undefined) {
		if (isSplitTurn) {
			compactedToTurn = Math.max(compactedFromTurn, keptFromTurn);
			partialEndTurn = true;
		} else {
			compactedToTurn = Math.max(compactedFromTurn, keptFromTurn - 1);
		}
	} else {
		compactedToTurn = Math.max(compactedFromTurn, lastTurn);
	}

	return {
		keptFromTurn,
		isSplitTurn,
		compactedFromTurn,
		compactedToTurn,
		partialEndTurn,
	};
}

/**
 * Format an era's turn range consistently across `<earlier-session>`, `recall`, and `/context`.
 */
export function formatEraRange(era: Pick<EraRecord, "fromTurn" | "toTurn" | "partialEndTurn">): string {
	const base = era.fromTurn === era.toTurn ? `Turn ${era.fromTurn}` : `Turns ${era.fromTurn}–${era.toTurn}`;
	return era.partialEndTurn ? `${base} (partial)` : base;
}

/**
 * Format the compact `<earlier-session>` index footer appended to every compaction summary.
 */
export function formatEarlierSessionBlock(eras: readonly EraRecord[]): string {
	if (eras.length === 0) return "";
	const lines = eras.map((e) => `- ${formatEraRange(e)}: ${e.summary}`);
	return (
		`\n\n---\n<earlier-session>\n` +
		`Compacted history from this session (raw turns and touched files stay searchable and readable verbatim via \`recall\`):\n` +
		`${lines.join("\n")}\n` +
		`</earlier-session>`
	);
}

/**
 * Assemble the final persisted compaction summary text.
 */
export function assembleCompactionSummary(handoffBody: string, eras: readonly EraRecord[]): string {
	const cleanBody = stripEarlierSessionBlock(handoffBody);
	return `${cleanBody}${formatEarlierSessionBlock(eras)}`;
}

export interface WarmPromptContext {
	compactedFromTurn: number;
	compactedToTurn: number;
	keptFromTurn?: number;
	isSplitTurn?: boolean;
	customInstructions?: string;
	hasActivePreviousSummary: boolean;
}

function formatPromptSpan(fromTurn: number, toTurn: number, isSplitTurn?: boolean): string {
	if (fromTurn === toTurn) {
		return isSplitTurn ? `the early part of Turn #${toTurn}` : `Turn #${toTurn}`;
	}
	return isSplitTurn ? `Turns #${fromTurn}–#${toTurn} (through the early part of Turn #${toTurn})` : `Turns #${fromTurn}–#${toTurn}`;
}

/**
 * Warm-prefix self-handoff prompt appended directly onto the live cached conversation.
 * Written in plain human-to-colleague style: context and whys, not rigid rules.
 */
export function buildWarmHandoffPrompt(ctx: WarmPromptContext): string {
	const spanLabel = formatPromptSpan(ctx.compactedFromTurn, ctx.compactedToTurn, ctx.isSplitTurn);

	let keptNote: string;
	if (ctx.keptFromTurn !== undefined && ctx.isSplitTurn) {
		keptNote = `The later part of Turn #${ctx.keptFromTurn} and any subsequent turns stay verbatim right after your handoff, so your future self will already see those directly; this handoff covers ${spanLabel} and how it leads into the kept continuation.`;
	} else if (ctx.keptFromTurn !== undefined) {
		keptNote = `Turns from #${ctx.keptFromTurn} onward stay verbatim right after your handoff, so your future self will already see those directly; this handoff covers ${spanLabel} and how it connects to where we are now.`;
	} else {
		keptNote = `This handoff replaces ${spanLabel} in active context.`;
	}

	const livingNote = ctx.hasActivePreviousSummary
		? `An earlier handoff is already in context; writing a fresh handoff for where things stand now lets finished or superseded threads compress away instead of accumulating.`
		: `Keeping it tight and high-signal leaves your future self plenty of room to work.`;

	const focusNote = ctx.customInstructions?.trim()
		? `\n\nThe user asked to focus on: ${ctx.customInstructions.trim()}`
		: "";

	return [
		`Context is compacting now. Write the handoff note your future self will wake up with to continue smoothly from here.`,
		``,
		`${keptNote} ${livingNote}`,
		``,
		`Nothing in this session is lost when context compacts: every earlier turn, tool output, and touched file stays in the session log and can be searched or read back verbatim anytime with \`recall\`. Because earlier history stays reachable on demand, you only need to carry forward what actively shapes decisions from here — what we're working toward and why (verbatim user wording or reasoning when nuance matters), current state, decisions and constraints still in play, gotchas, next steps, and any paths or symbols that matter right now.`,
		``,
		`Tool calls aren't executed during this handoff step, so just write the note directly. If you add a one-line \`<era>...</era>\` at the end, it becomes the compact session-map label specifically for ${spanLabel} (so summarize what happened in ${spanLabel} rather than the kept turns right after).${focusNote}`,
	].join("\n");
}

export interface FallbackPromptContext {
	conversationText: string;
	previousSummary?: string;
	compactedFromTurn: number;
	compactedToTurn: number;
	keptFromTurn?: number;
	isSplitTurn?: boolean;
	customInstructions?: string;
}

export const FALLBACK_SYSTEM_PROMPT = `You are writing a working handoff note for an AI coding assistant whose conversation context is being compacted. Output only the handoff note rather than continuing the conversation.`;

/**
 * Cold serialized fallback prompt (used on overflow or if the warm-prefix call can't complete).
 * Still non-hoarding and recall-aware — never emits `<read-files>` dumps.
 */
export function buildFallbackHandoffPrompt(ctx: FallbackPromptContext): string {
	const cleanedPrev = ctx.previousSummary
		? stripLegacyFileLists(stripEarlierSessionBlock(ctx.previousSummary))
		: "";

	const parts: string[] = [];
	parts.push(`<conversation>\n${ctx.conversationText}\n</conversation>`);
	if (cleanedPrev) {
		parts.push(`<previous-handoff>\n${cleanedPrev}\n</previous-handoff>`);
	}

	const spanLabel = formatPromptSpan(ctx.compactedFromTurn, ctx.compactedToTurn, ctx.isSplitTurn);
	let keptNote: string;
	if (ctx.keptFromTurn !== undefined && ctx.isSplitTurn) {
		keptNote = `The later part of Turn #${ctx.keptFromTurn} and subsequent turns stay verbatim right after this handoff, so this covers ${spanLabel} and how it leads into the kept continuation.`;
	} else if (ctx.keptFromTurn !== undefined) {
		keptNote = `Messages from Turn #${ctx.keptFromTurn} onward stay verbatim right after this handoff, so this covers ${spanLabel} and how it leads into the kept turns.`;
	} else {
		keptNote = `This handoff replaces ${spanLabel} in active context.`;
	}

	const focusNote = ctx.customInstructions?.trim()
		? `\n\nThe user asked to focus on: ${ctx.customInstructions.trim()}`
		: "";

	parts.push(
		[
			`Write a concise, living handoff note for the assistant picking up from here. ${keptNote}`,
			``,
			`Earlier turns, tool outputs, and touched files stay in the session log and remain searchable and readable verbatim via \`recall\`. Because nothing is lost, finished or superseded work can compress away rather than accumulating — carry forward what actively shapes the work now: what the user is after and why (preserving exact wording when nuance matters), current state, decisions and constraints still in play, gotchas, next steps, and paths or symbols relevant right now.`,
			``,
			`If you include a one-line \`<era>...</era>\` at the end, it becomes the session-map label specifically for ${spanLabel}.${focusNote}`,
		].join("\n"),
	);

	return parts.join("\n\n");
}

function firstUsefulLine(text: string): string {
	for (const raw of text.split("\n")) {
		const line = raw
			.replace(/^#+\s*/, "")
			.replace(/^[-*•]\s+/, "")
			.replace(/^[*_]+|[*_]+$/g, "")
			.trim();
		if (!line) continue;
		if (/^(goal|summary|handoff|current state|context|overview)$/i.test(line)) continue;
		return line;
	}
	return "";
}

function clipOneLine(text: string, maxChars: number): string {
	const single = text.replace(/\s+/g, " ").trim();
	return single.length > maxChars ? `${single.slice(0, maxChars - 1)}…` : single;
}
