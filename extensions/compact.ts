/**
 * Compaction and working-memory capabilities that belong to the agent.
 *
 * - Optimizes the common case (auto-compaction and /compact) with a warm-prefix
 *   self-handoff that reuses the live prompt cache, avoids unbounded file-list
 *   hoarding, and maintains a compact bounded index of earlier session eras.
 * - Gives the agent `recall` to search/read earlier compacted turns and query
 *   touched files on demand, and `context` to inspect, non-destructively tidy
 *   (`context_edit`), or voluntarily compact its active working context.
 *
 * See specs/PRODUCT.md and specs/TECH.md.
 */
import { contentText, StringEnum, uuidv7, type Message } from "@earendil-works/pi-ai";
import {
	convertToLlm,
	prepareBranchEntries,
	serializeConversation,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionBoundaryDraft,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	appendEra,
	assembleBranchSummary,
	assembleCompactionSummary,
	buildFallbackBranchHandoffPrompt,
	buildFallbackHandoffPrompt,
	buildWarmBranchHandoffPrompt,
	buildWarmHandoffPrompt,
	computeCompactionSpan,
	deriveFallbackEraLabel,
	extractPriorEras,
	FALLBACK_BRANCH_SYSTEM_PROMPT,
	FALLBACK_SYSTEM_PROMPT,
	formatEraRange,
	isAgencyBranchSummaryDetails,
	isAgencyCompactionDetails,
	parseHandoffOutput,
	type AgencyBranchSummaryDetails,
	type AgencyCompactionDetails,
	type CompactionMode,
	type EraRecord,
} from "./handoff.ts";
import {
	findTurnNumberForEntry,
	indexBranch,
	inspectActiveContext,
	listTouchedFiles,
	readTurns,
	resolveCutPoint,
	searchHistory,
	validateContextEdit,
	type BranchEntry,
	type ContextUsageSnapshot,
} from "./history.ts";

const RECALL_DESCRIPTION = `Look back into this session's full history, including turns that were compacted or trimmed from your active context. Nothing is deleted when Pi compacts or trims — the raw session branch stays intact on disk, so compaction summaries can stay lean and focused on what matters right now.

Call with no arguments to see the session's era map and turn ranges. Pass \`query\` to search across messages and tool outputs, \`from\`/\`to\` or \`entry_id\` to read earlier turns verbatim, or \`files: true\` to see which files were read, edited, or written (optionally scoped to a turn range) whenever you actually want that list.`;

const CONTEXT_DESCRIPTION = `See and shape your own active working context.

Call with no arguments (or \`action: "inspect"\`) to see how full your context window is and which entries are taking the most space, with their entry IDs and turn numbers.

With \`action: "edit"\`, you can collapse a heavy entry into a short note (\`replacement: "..."\`) or omit it (\`replacement: null\`) from future model requests using Pi's non-destructive \`context_edit\`. Raw history stays intact and readable via \`recall\`. Tradeoff worth knowing: editing earlier in the transcript invalidates provider prompt caching from that point onward, so it pays off for a huge log dump you just extracted the signal from or a finished dead-end exploration, not tiny tweaks.

With \`action: "compact"\`, you can write your own compaction checkpoint right now — useful at a clean phase pivot when you want to drop finished exploration and carry forward a crisp handoff. You don't have to manage compaction manually, though: automatic compaction already runs a cache-warmed living handoff when the window fills up.`;

const MAX_SUMMARY_OUTPUT_TOKENS = 8192;
const WARM_HEADROOM_TOKENS = 4096;

interface PendingVoluntaryCompaction {
	summary: string;
	eraLabel?: string;
	firstKeptEntryId?: string;
	firstKeptTurnNumber?: number;
}

interface ObservedProviderContext {
	sessionId: string;
	messages: Parameters<typeof convertToLlm>[0];
	projectionLength: number;
	lastProjectionTimestamp?: number;
}

function messageTimestamp(msg: unknown): number | undefined {
	if (!msg || typeof msg !== "object") return undefined;
	const ts = (msg as { timestamp?: unknown }).timestamp;
	return typeof ts === "number" ? ts : undefined;
}

export default function agencyCompactExtension(pi: ExtensionAPI) {
	let pendingEdits: SessionBoundaryDraft[] = [];
	let pendingCompaction: PendingVoluntaryCompaction | undefined;
	let lastObservedContext: ObservedProviderContext | undefined;

	function clearPending() {
		pendingEdits = [];
		pendingCompaction = undefined;
	}

	function clearObservedContext() {
		lastObservedContext = undefined;
	}

	pi.on("session_start", () => {
		clearPending();
		clearObservedContext();
	});
	pi.on("session_shutdown", () => {
		clearPending();
		clearObservedContext();
	});
	pi.on("session_before_switch", () => clearObservedContext());
	pi.on("session_tree", () => clearObservedContext());
	pi.on("agent_end", () => clearPending());

	// Capture the exact post-`context` transcript (including system messages, tool
	// declarations, and messages injected/filtered by other extensions like beads or docs)
	// so warm-prefix compaction sends a byte-identical prefix and hits the live prompt cache.
	pi.on("context_with_system", (event, ctx) => {
		const projection = ctx.sessionManager.buildSessionProjection();
		const projMessages = projection.messages;
		lastObservedContext = {
			sessionId: ctx.sessionManager.getSessionId(),
			messages: event.messages.slice(),
			projectionLength: projMessages.length,
			lastProjectionTimestamp:
				projMessages.length > 0 ? messageTimestamp(projMessages[projMessages.length - 1]) : undefined,
		};
	});

	const buildWarmLlmMessages = (ctx: ExtensionContext): Message[] => {
		const projection = ctx.sessionManager.buildSessionProjection();
		const projMessages = projection.messages;
		let warmSourceMessages = projMessages;

		if (
			lastObservedContext &&
			lastObservedContext.sessionId === ctx.sessionManager.getSessionId() &&
			projMessages.length >= lastObservedContext.projectionLength &&
			(lastObservedContext.projectionLength === 0 ||
				messageTimestamp(projMessages[lastObservedContext.projectionLength - 1]) ===
					lastObservedContext.lastProjectionTimestamp)
		) {
			const trailing = projMessages.slice(lastObservedContext.projectionLength);
			warmSourceMessages = [...lastObservedContext.messages, ...trailing];
		}

		return convertToLlm(warmSourceMessages);
	};

	// -------------------------------------------------------------------------
	// Auto-compaction & /compact (the common case)
	// -------------------------------------------------------------------------
	pi.on("session_before_compact", async (event, ctx) => {
		const model = ctx.model;
		if (!model) return;

		const { preparation, branchEntries, customInstructions, reason, signal } = event;
		if (signal.aborted) return;

		const rawEntries = branchEntries as unknown as BranchEntry[];
		const index = indexBranch(rawEntries);
		const lastTurn = index.turns.length;

		// Determine the turn span being compacted in this pass (handling mid-turn splits honestly).
		const provisionalSpan = computeCompactionSpan(index, [], preparation.firstKeptEntryId);
		const priorEras = extractPriorEras(
			index.latestCompaction,
			provisionalSpan.keptFromTurn ?? Math.max(1, lastTurn),
		);
		const span = computeCompactionSpan(index, priorEras, preparation.firstKeptEntryId);
		const isSplitTurn = Boolean(span.isSplitTurn || preparation.isSplitTurn);
		const { keptFromTurn, compactedFromTurn } = span;
		const compactedToTurn =
			isSplitTurn && keptFromTurn !== undefined
				? Math.max(compactedFromTurn, keptFromTurn)
				: span.compactedToTurn;
		const partialEndTurn = isSplitTurn && keptFromTurn !== undefined;

		const maxTokens = Math.min(MAX_SUMMARY_OUTPUT_TOKENS, model.maxTokens || MAX_SUMMARY_OUTPUT_TOKENS);
		const thinkingLevel = pi.getThinkingLevel();
		const reasoning = model.reasoning && thinkingLevel && thinkingLevel !== "off" ? thinkingLevel : undefined;

		let mode: CompactionMode = "warm";
		let rawOutput = "";
		let usage: Awaited<ReturnType<ReturnType<typeof ctx.modelRegistry.streamSimple>["result"]>>["usage"] | undefined;
		let warmSucceeded = false;

		// Path A (common case): Warm-prefix self-handoff on the live cached conversation.
		const canTryWarm =
			reason !== "overflow" &&
			model.contextWindow > 0 &&
			preparation.tokensBefore < model.contextWindow - WARM_HEADROOM_TOKENS;

		if (canTryWarm) {
			try {
				const llmMessages = buildWarmLlmMessages(ctx);
				if (llmMessages.length > 0 && llmMessages[0].role === "system") {
					const promptText = buildWarmHandoffPrompt({
						compactedFromTurn,
						compactedToTurn,
						keptFromTurn,
						isSplitTurn,
						customInstructions,
						hasActivePreviousSummary: Boolean(preparation.previousSummary),
					});

					const warmMessages: Message[] = [
						...llmMessages,
						{
							role: "user",
							content: [{ type: "text", text: promptText }],
							timestamp: Date.now(),
						},
					];

					// Keep sessionId + reasoning + default cacheRetention so the provider
					// reads the existing warm prefix cache instead of re-ingesting uncached tokens.
					const response = await ctx.modelRegistry
						.streamSimple(
							model,
							{ messages: warmMessages },
							{
								signal,
								sessionId: ctx.sessionManager.getSessionId(),
								maxTokens,
								...(reasoning ? { reasoning } : {}),
							},
						)
						.result();

					if (signal.aborted || response.stopReason === "aborted") {
						return { cancel: true };
					}

					const hasToolCall = response.content.some((b) => b.type === "toolCall");
					const text = contentText(response.content).trim();
					if (
						response.stopReason !== "error" &&
						response.stopReason !== "length" &&
						!hasToolCall &&
						text.length > 0
					) {
						rawOutput = text;
						usage = response.usage;
						warmSucceeded = true;
						mode = "warm";
					}
				}
			} catch (err) {
				if (signal.aborted) return { cancel: true };
				// Warm-prefix attempt failed (e.g. context edge or provider quirk); fall through to Path B.
				if (ctx.hasUI) {
					const msg = err instanceof Error ? err.message : String(err);
					ctx.ui.notify(`Warm handoff fell back to serialized summary (${msg})`, "info");
				}
			}
		}

		// Path B (overflow or warm fallback): Clean serialized handoff (no hoarding, no file-list dump).
		if (!warmSucceeded) {
			mode = "fallback";
			const messagesForFallback = [
				...preparation.messagesToSummarize,
				...(preparation.isSplitTurn ? preparation.turnPrefixMessages : []),
			];
			const conversationText = serializeConversation(convertToLlm(messagesForFallback));
			const promptText = buildFallbackHandoffPrompt({
				conversationText,
				previousSummary: preparation.previousSummary,
				compactedFromTurn,
				compactedToTurn,
				keptFromTurn,
				isSplitTurn,
				customInstructions,
			});

			try {
				const response = await ctx.modelRegistry
					.streamSimple(
						model,
						{
							systemPrompt: FALLBACK_SYSTEM_PROMPT,
							messages: [
								{
									role: "user",
									content: [{ type: "text", text: promptText }],
									timestamp: Date.now(),
								},
							],
						},
						{
							signal,
							sessionId: uuidv7(),
							cacheRetention: "none",
							maxTokens,
							...(reasoning ? { reasoning } : {}),
						},
					)
					.result();

				if (signal.aborted || response.stopReason === "aborted") {
					return { cancel: true };
				}
				if (response.stopReason === "error" || response.stopReason === "length") {
					return; // Let Pi's default error handling / fallback take over.
				}
				const text = contentText(response.content).trim();
				if (!text) return;
				rawOutput = text;
				usage = response.usage;
			} catch {
				if (signal.aborted) return { cancel: true };
				return; // Fall back to stock compaction on unexpected error.
			}
		}

		const fallbackLabel = deriveFallbackEraLabel(index, compactedFromTurn, compactedToTurn, rawOutput);
		const { body, eraLabel } = parseHandoffOutput(rawOutput, fallbackLabel);
		const now = new Date().toISOString();
		const era: EraRecord = {
			fromTurn: compactedFromTurn,
			toTurn: compactedToTurn,
			...(partialEndTurn ? { partialEndTurn: true } : {}),
			summary: eraLabel,
			mode,
			timestamp: now,
		};
		const eras = appendEra(priorEras, era);
		const summary = assembleCompactionSummary(body, eras);

		const details: AgencyCompactionDetails = {
			version: 1,
			mode,
			era,
			eras,
			compactedTurns: { from: compactedFromTurn, to: compactedToTurn },
			cacheReadTokens: usage?.cacheRead,
			cacheWriteTokens: usage?.cacheWrite,
			inputTokens: usage?.input,
		};

		return {
			compaction: {
				summary,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				usage,
				details,
			},
		};
	});

	pi.on("session_compact", (event, ctx) => {
		clearObservedContext();
		if (!ctx.hasUI) return;
		const details = event.compactionEntry.details;
		if (!isAgencyCompactionDetails(details)) return;

		const totalIn =
			(details.cacheReadTokens ?? 0) + (details.cacheWriteTokens ?? 0) + (details.inputTokens ?? 0);
		const cacheNote =
			details.mode === "warm" && totalIn > 0
				? `, ${Math.round(((details.cacheReadTokens ?? 0) / totalIn) * 100)}% cache read`
				: "";
		const summaryTok = Math.ceil(event.compactionEntry.summary.length / 4);
		ctx.ui.notify(
			`Compacted (${details.mode}${cacheNote}): ${formatTok(event.compactionEntry.tokensBefore)} → ~${formatTok(summaryTok)} summary`,
			"info",
		);
	});

	// -------------------------------------------------------------------------
	// `/tree` branch summarization (same warm-prefix, non-hoarding approach)
	// -------------------------------------------------------------------------
	pi.on("session_before_tree", async (event, ctx) => {
		const { preparation, signal } = event;
		if (!preparation.userWantsSummary || preparation.entriesToSummarize.length === 0) return;
		if (signal.aborted) return;

		const model = ctx.model;
		if (!model) return;

		// Identify the turn span of the abandoned branch so warm-prefix summarization
		// stays focused on only the branch being left behind.
		const rawBranch = (
			preparation.oldLeafId
				? ctx.sessionManager.getBranch(preparation.oldLeafId)
				: ctx.sessionManager.getBranch()
		) as unknown as BranchEntry[];
		const index = indexBranch(rawBranch);
		let branchFromTurn: number | undefined;
		let branchToTurn: number | undefined;
		for (const entry of preparation.entriesToSummarize) {
			const tn = findTurnNumberForEntry(index, entry.id);
			if (tn === undefined) continue;
			if (branchFromTurn === undefined || tn < branchFromTurn) branchFromTurn = tn;
			if (branchToTurn === undefined || tn > branchToTurn) branchToTurn = tn;
		}

		const maxTokens = Math.min(MAX_SUMMARY_OUTPUT_TOKENS, model.maxTokens || MAX_SUMMARY_OUTPUT_TOKENS);
		const thinkingLevel = pi.getThinkingLevel();
		const reasoning = model.reasoning && thinkingLevel && thinkingLevel !== "off" ? thinkingLevel : undefined;

		let mode: "warm" | "fallback" = "warm";
		let rawOutput = "";
		let usage: Awaited<ReturnType<ReturnType<typeof ctx.modelRegistry.streamSimple>["result"]>>["usage"] | undefined;
		let warmSucceeded = false;

		const currentUsage = ctx.getContextUsage();
		const currentTokens = currentUsage?.tokens ?? index.activeTokensEstimated;
		const isLeavingCurrentLeaf =
			!preparation.oldLeafId || ctx.sessionManager.getLeafId() === preparation.oldLeafId;
		const canTryWarm =
			isLeavingCurrentLeaf &&
			model.contextWindow > 0 &&
			currentTokens < model.contextWindow - WARM_HEADROOM_TOKENS;

		if (canTryWarm) {
			try {
				const llmMessages = buildWarmLlmMessages(ctx);
				if (llmMessages.length > 0 && llmMessages[0].role === "system") {
					const promptText = buildWarmBranchHandoffPrompt({
						fromTurn: branchFromTurn,
						toTurn: branchToTurn,
						customInstructions: preparation.customInstructions,
						replaceInstructions: preparation.replaceInstructions,
					});

					const warmMessages: Message[] = [
						...llmMessages,
						{
							role: "user",
							content: [{ type: "text", text: promptText }],
							timestamp: Date.now(),
						},
					];

					const response = await ctx.modelRegistry
						.streamSimple(
							model,
							{ messages: warmMessages },
							{
								signal,
								sessionId: ctx.sessionManager.getSessionId(),
								maxTokens,
								...(reasoning ? { reasoning } : {}),
							},
						)
						.result();

					if (signal.aborted || response.stopReason === "aborted") {
						return { cancel: true };
					}

					const hasToolCall = response.content.some((b) => b.type === "toolCall");
					const text = contentText(response.content).trim();
					if (
						response.stopReason !== "error" &&
						response.stopReason !== "length" &&
						!hasToolCall &&
						text.length > 0
					) {
						rawOutput = text;
						usage = response.usage;
						warmSucceeded = true;
						mode = "warm";
					}
				}
			} catch {
				if (signal.aborted) return { cancel: true };
				// Fall through to clean serialized branch summary.
			}
		}

		if (!warmSucceeded) {
			mode = "fallback";
			const contextWindow = model.contextWindow || 128_000;
			const tokenBudget = Math.max(8_192, contextWindow - 16_384);
			const { messages } = prepareBranchEntries(preparation.entriesToSummarize, tokenBudget);
			if (messages.length === 0) {
				return {
					summary: {
						summary: assembleBranchSummary("No conversation content to summarize on the explored branch."),
						details: { version: 1, kind: "branch", mode: "fallback" } satisfies AgencyBranchSummaryDetails,
					},
				};
			}

			const conversationText = serializeConversation(convertToLlm(messages));
			const promptText = buildFallbackBranchHandoffPrompt({
				conversationText,
				customInstructions: preparation.customInstructions,
				replaceInstructions: preparation.replaceInstructions,
			});

			try {
				const response = await ctx.modelRegistry
					.streamSimple(
						model,
						{
							systemPrompt: FALLBACK_BRANCH_SYSTEM_PROMPT,
							messages: [
								{
									role: "user",
									content: [{ type: "text", text: promptText }],
									timestamp: Date.now(),
								},
							],
						},
						{
							signal,
							sessionId: uuidv7(),
							cacheRetention: "none",
							maxTokens,
							...(reasoning ? { reasoning } : {}),
						},
					)
					.result();

				if (signal.aborted || response.stopReason === "aborted") {
					return { cancel: true };
				}
				if (response.stopReason === "error" || response.stopReason === "length") {
					return;
				}
				const text = contentText(response.content).trim();
				if (!text) return;
				rawOutput = text;
				usage = response.usage;
			} catch {
				if (signal.aborted) return { cancel: true };
				return;
			}
		}

		const summary = assembleBranchSummary(rawOutput);
		const details: AgencyBranchSummaryDetails = {
			version: 1,
			kind: "branch",
			mode,
			fromTurn: branchFromTurn,
			toTurn: branchToTurn,
			cacheReadTokens: usage?.cacheRead,
			cacheWriteTokens: usage?.cacheWrite,
			inputTokens: usage?.input,
		};

		return {
			summary: {
				summary,
				details,
				usage,
			},
		};
	});

	pi.on("session_tree", (event, ctx) => {
		clearObservedContext();
		if (!ctx.hasUI || !event.summaryEntry) return;
		const details = event.summaryEntry.details;
		if (!isAgencyBranchSummaryDetails(details)) return;

		const totalIn =
			(details.cacheReadTokens ?? 0) + (details.cacheWriteTokens ?? 0) + (details.inputTokens ?? 0);
		const cacheNote =
			details.mode === "warm" && totalIn > 0
				? `, ${Math.round(((details.cacheReadTokens ?? 0) / totalIn) * 100)}% cache read`
				: "";
		const summaryTok = Math.ceil(event.summaryEntry.summary.length / 4);
		ctx.ui.notify(`Branch summary (${details.mode}${cacheNote}): ~${formatTok(summaryTok)}`, "info");
	});

	// -------------------------------------------------------------------------
	// Boundary commit for voluntary `context` edits & self-compaction
	// -------------------------------------------------------------------------
	pi.on("turn_end", (event, ctx) => {
		if (pendingEdits.length === 0 && !pendingCompaction) return;
		if (event.outcome !== "completed") {
			clearPending();
			return;
		}

		const drafts: SessionBoundaryDraft[] = [...event.entries, ...pendingEdits];

		if (pendingCompaction) {
			const rawEntries = ctx.sessionManager.getBranch() as unknown as BranchEntry[];
			const index = indexBranch(rawEntries);
			const firstKeptEntryId = pendingCompaction.firstKeptEntryId ?? event.messageEntryId;
			const lastTurn = index.turns.length;

			const provisional = computeCompactionSpan(index, [], firstKeptEntryId);
			const keptTurn = pendingCompaction.firstKeptTurnNumber ?? provisional.keptFromTurn;
			const priorEras = extractPriorEras(index.latestCompaction, keptTurn ?? Math.max(1, lastTurn));
			const span = computeCompactionSpan(index, priorEras, firstKeptEntryId);
			const { compactedFromTurn, compactedToTurn, partialEndTurn } = span;

			const fallbackLabel = deriveFallbackEraLabel(index, compactedFromTurn, compactedToTurn, pendingCompaction.summary);
			const { body, eraLabel } = parseHandoffOutput(
				pendingCompaction.summary,
				pendingCompaction.eraLabel || fallbackLabel,
			);
			const era: EraRecord = {
				fromTurn: compactedFromTurn,
				toTurn: compactedToTurn,
				...(partialEndTurn ? { partialEndTurn: true } : {}),
				summary: pendingCompaction.eraLabel?.trim() || eraLabel,
				mode: "self",
				timestamp: new Date().toISOString(),
			};
			const eras = appendEra(priorEras, era);
			const summary = assembleCompactionSummary(body, eras);
			const details: AgencyCompactionDetails = {
				version: 1,
				mode: "self",
				era,
				eras,
				compactedTurns: { from: compactedFromTurn, to: compactedToTurn },
			};

			drafts.push({
				type: "compaction",
				summary,
				firstKeptEntryId,
				details,
			});
		}

		clearPending();
		return { entries: drafts };
	});

	// -------------------------------------------------------------------------
	// Tool 1: `recall`
	// -------------------------------------------------------------------------
	pi.registerTool({
		name: "recall",
		label: "Recall Session History",
		description: RECALL_DESCRIPTION,
		promptSnippet: "Search or read back earlier (including compacted) turns and touched files from this session.",
		parameters: Type.Object({
			query: Type.Optional(
				Type.String({
					description: "Text or regex pattern to search for across earlier turns and tool outputs.",
				}),
			),
			regex: Type.Optional(
				Type.Boolean({
					description: "Interpret query as a JavaScript regular expression (default false, case-insensitive).",
				}),
			),
			scope: Type.Optional(
				StringEnum(["all", "compacted", "active"] as const, {
					description: "Limit search or file listing to compacted history, active context, or all (default all).",
				}),
			),
			role: Type.Optional(
				StringEnum(["all", "user", "assistant", "toolResult", "custom"] as const, {
					description: "Filter search matches by message role (default all).",
				}),
			),
			limit: Type.Optional(
				Type.Number({
					description: "Maximum search matches to return (default 15, max 50).",
					minimum: 1,
					maximum: 50,
				}),
			),
			from: Type.Optional(
				Type.Number({
					description: "1-based starting turn number to read (or scope file listing).",
					minimum: 1,
				}),
			),
			to: Type.Optional(
				Type.Number({
					description: "1-based ending turn number to read (inclusive; defaults to from+4 when reading).",
					minimum: 1,
				}),
			),
			entry_id: Type.Optional(
				Type.String({
					description: "Read a single session entry verbatim by its entry ID.",
				}),
			),
			include_tool_results: Type.Optional(
				Type.Boolean({
					description: "Include toolResult bodies when reading turns (default true).",
				}),
			),
			max_chars: Type.Optional(
				Type.Number({
					description: "Character cap for returned turn/entry text (default 16000, max 48000).",
					minimum: 500,
					maximum: 48000,
				}),
			),
			files: Type.Optional(
				Type.Boolean({
					description: "List files read, edited, or written (most recently touched first), optionally scoped by from/to/scope.",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const rawEntries = ctx.sessionManager.getBranch() as unknown as BranchEntry[];
			const index = indexBranch(rawEntries);

			// Mode 1: On-demand touched files report
			if (params.files) {
				const report = listTouchedFiles(index, {
					from: params.from,
					to: params.to,
					scope: params.scope,
				});
				const lines: string[] = [];
				const rangeLabel =
					params.from || params.to
						? ` (turns ${params.from ?? 1}–${params.to ?? index.turns.length})`
						: "";
				lines.push(`Touched files [${report.scope}${rangeLabel}]: ${report.totalFiles} total (${report.modified.length} modified, ${report.readOnly.length} read-only)`);
				if (report.modified.length > 0) {
					lines.push("\nModified:");
					for (const f of report.modified) {
						lines.push(`- ${f.path} [${f.ops.join(", ")}] (turns: ${f.turns.join(", ")})`);
					}
				}
				if (report.readOnly.length > 0) {
					lines.push("\nRead only:");
					for (const f of report.readOnly) {
						lines.push(`- ${f.path} (turns: ${f.turns.join(", ")})`);
					}
				}
				if (report.totalFiles === 0) {
					lines.push("No read/edit/write tool file operations found in this scope.");
				}
				return {
					content: [{ type: "text", text: lines.join("\n") }],
					details: { mode: "files", totalFiles: report.totalFiles, modified: report.modified.length, readOnly: report.readOnly.length },
				};
			}

			// Mode 2: Search
			if (params.query !== undefined) {
				const result = searchHistory(index, params.query, {
					regex: params.regex,
					scope: params.scope,
					role: params.role,
					limit: params.limit,
				});
				if (result.error) {
					return { content: [{ type: "text", text: result.error }], isError: true, details: { mode: "search" } };
				}
				if (result.matches.length === 0) {
					return {
						content: [{ type: "text", text: `No matches for "${params.query}" (scope: ${result.scope}, ${index.turns.length} total turns).` }],
						details: { mode: "search", totalMatches: 0 },
					};
				}
				const lines: string[] = [
					`Found ${result.totalMatches} matching entr${result.totalMatches === 1 ? "y" : "ies"} for "${params.query}" (showing ${result.matches.length}, scope: ${result.scope}):`,
				];
				for (const m of result.matches) {
					const roleStr = m.toolName ? `${m.role}:${m.toolName}` : m.role;
					lines.push(
						`- Turn #${m.turnNumber} · ${roleStr} · id=${m.entryId} · ${m.status} (${m.matchCount}×)\n  ${m.snippet}`,
					);
				}
				if (result.truncated) {
					lines.push(`\n(${result.totalMatches - result.matches.length} more matches omitted; narrow query/scope or raise limit.)`);
				}
				return {
					content: [{ type: "text", text: lines.join("\n") }],
					details: { mode: "search", totalMatches: result.totalMatches, shown: result.matches.length },
				};
			}

			// Mode 3: Read specific entry or turn range
			if (params.entry_id !== undefined || params.from !== undefined || params.to !== undefined) {
				const res = readTurns(index, {
					from: params.from,
					to: params.to,
					entryId: params.entry_id,
					includeToolResults: params.include_tool_results,
					maxChars: params.max_chars,
				});
				if (res.notFound) {
					return { content: [{ type: "text", text: res.notFound }], isError: true, details: { mode: "read" } };
				}
				return {
					content: [{ type: "text", text: res.text }],
					details: { mode: "read", turnsShown: res.turnsShown, truncated: res.truncated },
				};
			}

			// Mode 4 (no args): Session overview / era map
			const lines: string[] = [
				`Session history: ${index.turns.length} turn(s), ${index.compactions.length} compaction(s).`,
			];
			if (index.compactedTurnRange || index.splitTurnNumber !== undefined) {
				const parts: string[] = [];
				if (index.compactedTurnRange) {
					parts.push(`#${index.compactedTurnRange.from}–#${index.compactedTurnRange.to}`);
				}
				if (index.splitTurnNumber !== undefined) {
					parts.push(
						index.compactedTurnRange
							? `(plus early part of #${index.splitTurnNumber})`
							: `early part of #${index.splitTurnNumber}`,
					);
				}
				lines.push(`Compacted turns: ${parts.join(" ")}`);
			}
			if (index.activeTurnRange) {
				const fromLabel =
					index.splitTurnNumber === index.activeTurnRange.from
						? `#${index.activeTurnRange.from} (partial)`
						: `#${index.activeTurnRange.from}`;
				lines.push(`Active context turns: ${fromLabel}–#${index.activeTurnRange.to}`);
			}
			const eras = extractPriorEras(index.latestCompaction, index.turns.length + 1);
			if (eras.length > 0) {
				lines.push("\nCompacted eras:");
				for (const era of eras) {
					lines.push(`- ${formatEraRange(era)} (${era.mode}): ${era.summary}`);
				}
			} else {
				lines.push("\nNo compactions yet — all turns are currently in active context.");
			}
			lines.push(
				`\nUse recall({ query: "..." }) to search, recall({ from: N, to: M }) to read turns verbatim, or recall({ files: true }) to list touched files.`,
			);
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { mode: "overview", totalTurns: index.turns.length, eras: eras.length },
			};
		},
	});

	// -------------------------------------------------------------------------
	// Tool 2: `context`
	// -------------------------------------------------------------------------
	pi.registerTool({
		name: "context",
		label: "Working Context",
		description: CONTEXT_DESCRIPTION,
		promptSnippet: "Inspect active context size, non-destructively collapse/omit heavy entries, or write a voluntary compaction handoff.",
		parameters: Type.Object({
			action: Type.Optional(
				StringEnum(["inspect", "edit", "compact"] as const, {
					description: "What to do: inspect active context (default), edit an entry with context_edit, or write a voluntary compaction checkpoint.",
				}),
			),
			// For action: "edit"
			target_id: Type.Optional(
				Type.String({
					description: "Entry ID from context({ action: 'inspect' }) to replace or omit.",
				}),
			),
			replacement: Type.Optional(
				Type.Union([Type.String(), Type.Null()], {
					description: "Concise replacement text to collapse the entry into, or null to omit it from future model requests.",
				}),
			),
			// For action: "compact"
			summary: Type.Optional(
				Type.String({
					description: "Your handoff summary for action: 'compact'. Keep it focused on active intent, state, decisions, and next steps; earlier turns stay reachable via recall.",
				}),
			),
			era: Type.Optional(
				Type.String({
					description: "Optional one-line label describing the stretch of work being compacted (for the era index).",
				}),
			),
			keep_from_turn: Type.Optional(
				Type.Number({
					description: "Optional 1-based turn number to keep verbatim after this compaction. Omit to keep from this turn onward.",
					minimum: 1,
				}),
			),
			keep_from_entry_id: Type.Optional(
				Type.String({
					description: "Optional entry ID to keep verbatim after this compaction (must not be a toolResult).",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const action = params.action ?? "inspect";
			const rawEntries = ctx.sessionManager.getBranch() as unknown as BranchEntry[];
			const index = indexBranch(rawEntries);

			if (action === "inspect") {
				const usage = readUsage(ctx);
				const report = inspectActiveContext(index, usage);
				return {
					content: [{ type: "text", text: formatInspectionReport(report) }],
					details: {
						action: "inspect",
						tokens: usage?.tokens ?? report.activeTokensEstimated,
						percent: usage?.percent,
						activeTurns: report.activeTurns,
						compactedTurns: report.compactedTurns,
					},
				};
			}

			if (action === "edit") {
				if (!params.target_id) {
					return {
						content: [{ type: "text", text: "Provide target_id (from context({ action: 'inspect' })) to edit." }],
						isError: true,
						details: { action: "edit" },
					};
				}
				const replacement = params.replacement === undefined ? null : params.replacement;
				const check = validateContextEdit(index, params.target_id, replacement);
				if (!check.ok) {
					return {
						content: [{ type: "text", text: check.error }],
						isError: true,
						details: { action: "edit", targetId: params.target_id },
					};
				}

				pendingEdits.push(...check.drafts);
				const pairedNote =
					check.pairedToolResultIds.length > 0
						? ` (also omitting paired toolResult(s): ${check.pairedToolResultIds.join(", ")})`
						: "";
				const verb = replacement === null ? "omit" : `replace with ${replacement.length} chars`;
				const delta =
					check.estimatedTokensFreed >= 0
						? `~${formatTok(check.estimatedTokensFreed)} freed`
						: `~${formatTok(-check.estimatedTokensFreed)} added`;

				return {
					content: [
						{
							type: "text",
							text:
								`Queued context_edit for entry ${params.target_id} (Turn #${check.target.turnNumber}, ${check.target.role}): ` +
								`${verb}${pairedNote}. Takes effect at the end of this turn (${delta}). Raw content remains accessible via recall.`,
						},
					],
					details: {
						action: "edit",
						targetId: params.target_id,
						pairedToolResultIds: check.pairedToolResultIds,
						estimatedTokensFreed: check.estimatedTokensFreed,
					},
				};
			}

			// action === "compact"
			const summaryText = params.summary?.trim();
			if (!summaryText) {
				return {
					content: [{ type: "text", text: "Provide a non-empty `summary` for action: 'compact'." }],
					isError: true,
					details: { action: "compact" },
				};
			}

			let firstKeptEntryId: string | undefined;
			let firstKeptTurnNumber: number | undefined;

			if (params.keep_from_turn !== undefined || params.keep_from_entry_id !== undefined) {
				const resolved = resolveCutPoint(index, {
					keepFromTurn: params.keep_from_turn,
					keepFromEntryId: params.keep_from_entry_id,
				});
				if (!resolved.ok) {
					return {
						content: [{ type: "text", text: resolved.error }],
						isError: true,
						details: { action: "compact" },
					};
				}
				firstKeptEntryId = resolved.entryId;
				firstKeptTurnNumber = resolved.turnNumber;
			}

			pendingCompaction = {
				summary: summaryText,
				eraLabel: params.era,
				firstKeptEntryId,
				firstKeptTurnNumber,
			};

			const keepDesc = firstKeptEntryId
				? `keeping from Turn #${firstKeptTurnNumber} (entry ${firstKeptEntryId}) onward`
				: "keeping from this turn onward";

			return {
				content: [
					{
						type: "text",
						text:
							`Queued voluntary compaction checkpoint (~${formatTok(Math.ceil(summaryText.length / 4))} summary, ${keepDesc}). ` +
							`Takes effect at the end of this turn; all earlier turns stay reachable via recall.`,
					},
				],
				details: { action: "compact", firstKeptEntryId: firstKeptEntryId ?? "current-turn" },
			};
		},
	});

	// -------------------------------------------------------------------------
	// User command: `/context`
	// -------------------------------------------------------------------------
	pi.registerCommand("context", {
		description: "Show active context usage, largest entries, edits, and compacted eras (/context eras for full history)",
		handler: async (args, ctx) => {
			const rawEntries = ctx.sessionManager.getBranch() as unknown as BranchEntry[];
			const index = indexBranch(rawEntries);
			const usage = readUsage(ctx);

			if (args.trim() === "eras") {
				const eras = extractPriorEras(index.latestCompaction, index.turns.length + 1);
				if (eras.length === 0) {
					ctx.ui.notify("No compacted eras in this session yet.", "info");
					return;
				}
				const lines = ["Compacted session eras:"];
				for (const era of eras) {
					lines.push(`- ${formatEraRange(era)} [${era.mode}]: ${era.summary}`);
				}
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			const report = inspectActiveContext(index, usage, 8);
			ctx.ui.notify(formatInspectionReport(report), "info");
		},
	});
}

function readUsage(ctx: ExtensionContext): ContextUsageSnapshot | undefined {
	const u = ctx.getContextUsage();
	if (!u) return undefined;
	return { tokens: u.tokens, contextWindow: u.contextWindow, percent: u.percent };
}

function formatTok(n: number): string {
	if (n >= 1000) return `${(n / 1000).toFixed(1)}k tok`;
	return `${n} tok`;
}

function formatInspectionReport(report: ReturnType<typeof inspectActiveContext>): string {
	const lines: string[] = [];
	if (report.usage && report.usage.tokens !== null) {
		const pct = report.usage.percent !== null ? ` (${report.usage.percent.toFixed(1)}%)` : "";
		lines.push(
			`Active context: ${report.usage.tokens.toLocaleString()} / ${report.usage.contextWindow.toLocaleString()} tokens${pct}`,
		);
	} else {
		lines.push(`Active context: ~${report.activeTokensEstimated.toLocaleString()} tokens estimated`);
	}

	const rangeBits: string[] = [`${report.totalTurns} total turns`];
	if (report.activeTurnRange) {
		const fromLabel =
			report.splitTurnNumber === report.activeTurnRange.from
				? `#${report.activeTurnRange.from} (partial)`
				: `#${report.activeTurnRange.from}`;
		rangeBits.push(`active ${fromLabel}–#${report.activeTurnRange.to}`);
	}
	if (report.compactedTurnRange || report.splitTurnNumber !== undefined) {
		if (report.compactedTurnRange && report.splitTurnNumber !== undefined) {
			rangeBits.push(`compacted #${report.compactedTurnRange.from}–#${report.compactedTurnRange.to} (+part of #${report.splitTurnNumber})`);
		} else if (report.compactedTurnRange) {
			rangeBits.push(`compacted #${report.compactedTurnRange.from}–#${report.compactedTurnRange.to}`);
		} else {
			rangeBits.push(`compacted part of #${report.splitTurnNumber}`);
		}
	}
	if (report.activeEditCount > 0) {
		rangeBits.push(`${report.activeEditCount} active context_edit(s)`);
	}
	lines.push(rangeBits.join(" · "));

	if (report.latestCompaction) {
		const d = report.latestCompaction.details;
		if (isAgencyCompactionDetails(d)) {
			const totalIn = (d.cacheReadTokens ?? 0) + (d.cacheWriteTokens ?? 0) + (d.inputTokens ?? 0);
			const cacheBit =
				d.mode === "warm" && totalIn > 0
					? `, ${Math.round(((d.cacheReadTokens ?? 0) / totalIn) * 100)}% cache read`
					: "";
			lines.push(
				`Compactions: ${report.compactionCount} (latest: ${d.mode}${cacheBit}, summary ~${formatTok(report.summaryTokens)}, ${d.eras.length} era(s) indexed)`,
			);
		} else {
			lines.push(`Compactions: ${report.compactionCount} (latest summary ~${formatTok(report.summaryTokens)})`);
		}
	}

	if (report.largestEntries.length > 0) {
		lines.push("\nLargest entries in active context:");
		for (const item of report.largestEntries) {
			const role = item.toolName ? `${item.role}:${item.toolName}` : item.role;
			const edited = item.editState ? ` [${item.editState}]` : "";
			lines.push(`- id=${item.id} · Turn #${item.turnNumber} · ${role} · ~${formatTok(item.tokens)}${edited} — ${item.preview}`);
		}
	}

	return lines.join("\n");
}
