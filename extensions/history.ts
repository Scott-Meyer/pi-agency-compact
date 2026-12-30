/**
 * Pure session-branch indexer, recall engine, and active-context inspector.
 *
 * No Pi runtime imports: operates on structural session entry shapes matching
 * `ctx.sessionManager.getBranch()`.
 */

export interface ContentBlock {
	type: string;
	text?: string;
	thinking?: string;
	name?: string;
	id?: string;
	arguments?: Record<string, unknown>;
}

export interface RawMessage {
	role: string;
	content?: string | ContentBlock[] | null;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
	command?: string;
	output?: string;
	excludeFromContext?: boolean;
	nestedCalls?: { calls?: Array<{ name: string; arguments?: Record<string, unknown> }> };
	timestamp?: number;
}

export interface BranchEntry {
	type: string;
	id: string;
	parentId?: string | null;
	timestamp?: string;
	// message
	message?: RawMessage;
	// custom_message
	customType?: string;
	content?: string | ContentBlock[];
	display?: boolean;
	// compaction
	summary?: string;
	firstKeptEntryId?: string;
	tokensBefore?: number;
	fromHook?: boolean;
	details?: unknown;
	usage?: {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
		totalTokens?: number;
	};
	// branch_summary
	fromId?: string;
	// context_edit
	targetId?: string;
	replacement?: null | { content: string | ContentBlock[] };
}

export interface ToolCallSummary {
	id?: string;
	name: string;
	arguments: Record<string, unknown>;
}

export type FileOpKind = "read" | "edit" | "write";

export interface IndexedEntry {
	id: string;
	branchIndex: number;
	turnNumber: number;
	entryType: string;
	role: string;
	timestamp?: string;
	inActiveRange: boolean;
	inActiveContext: boolean;
	compacted: boolean;
	editState?: "omitted" | "replaced";
	rawTokens: number;
	activeTokens: number;
	rawText: string;
	activeText: string;
	preview: string;
	toolCalls: ToolCallSummary[];
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
	customType?: string;
	editable: boolean;
	validCutPoint: boolean;
	fileOps: Array<{ path: string; op: FileOpKind }>;
}

export interface IndexedTurn {
	number: number;
	timestamp?: string;
	entries: IndexedEntry[];
	inActiveContext: boolean;
	compacted: boolean;
	rawTokens: number;
	activeTokens: number;
	preview: string;
}

export interface IndexedCompaction {
	id: string;
	branchIndex: number;
	timestamp?: string;
	firstKeptEntryId?: string;
	tokensBefore?: number;
	summary: string;
	summaryTokens: number;
	fromHook?: boolean;
	details?: unknown;
	usage?: BranchEntry["usage"];
}

export interface BranchIndex {
	turns: IndexedTurn[];
	entriesById: Map<string, IndexedEntry>;
	entryTurnById: Map<string, number>;
	entryBranchIndexById: Map<string, number>;
	compactions: IndexedCompaction[];
	latestCompaction?: IndexedCompaction;
	activeTurnRange: { from: number; to: number } | null;
	compactedTurnRange: { from: number; to: number } | null;
	splitTurnNumber?: number;
	activeEditCount: number;
	activeTokensEstimated: number;
}

export interface SearchOptions {
	regex?: boolean;
	scope?: "all" | "compacted" | "active";
	role?: "all" | "user" | "assistant" | "toolResult" | "custom";
	limit?: number;
	contextChars?: number;
}

export interface SearchMatch {
	turnNumber: number;
	entryId: string;
	role: string;
	toolName?: string;
	timestamp?: string;
	status: "active" | "compacted" | "omitted" | "replaced";
	snippet: string;
	matchCount: number;
}

export interface SearchResult {
	query: string;
	regex: boolean;
	scope: "all" | "compacted" | "active";
	matches: SearchMatch[];
	totalMatches: number;
	truncated: boolean;
	error?: string;
}

export interface ReadTurnsOptions {
	from?: number;
	to?: number;
	entryId?: string;
	includeToolResults?: boolean;
	maxChars?: number;
}

export interface ReadTurnsResult {
	text: string;
	turnsShown: number[];
	totalTurns: number;
	truncated: boolean;
	notFound?: string;
}

export interface FileTouch {
	path: string;
	ops: FileOpKind[];
	turns: number[];
	lastTurn: number;
}

export interface FileTouchReport {
	scope: "all" | "compacted" | "active";
	fromTurn?: number;
	toTurn?: number;
	modified: FileTouch[];
	readOnly: FileTouch[];
	totalFiles: number;
}

export interface ContextUsageSnapshot {
	tokens: number | null;
	contextWindow: number;
	percent: number | null;
}

export interface ContextInspection {
	usage?: ContextUsageSnapshot;
	activeTokensEstimated: number;
	summaryTokens: number;
	totalTurns: number;
	activeTurns: number;
	compactedTurns: number;
	activeTurnRange: { from: number; to: number } | null;
	compactedTurnRange: { from: number; to: number } | null;
	splitTurnNumber?: number;
	activeEditCount: number;
	compactionCount: number;
	latestCompaction?: IndexedCompaction;
	largestEntries: Array<{
		id: string;
		turnNumber: number;
		role: string;
		toolName?: string;
		tokens: number;
		editState?: "omitted" | "replaced";
		preview: string;
	}>;
}

export interface ContextEditDraft {
	type: "context_edit";
	targetId: string;
	replacement: null | { content: string };
}

export type ContextEditValidation =
	| {
			ok: true;
			drafts: ContextEditDraft[];
			pairedToolResultIds: string[];
			estimatedTokensFreed: number;
			target: IndexedEntry;
	  }
	| {
			ok: false;
			error: string;
	  };

const IMAGE_ESTIMATED_CHARS = 4800;

export function estimateCharsTokens(chars: number): number {
	return chars <= 0 ? 0 : Math.ceil(chars / 4);
}

function contentToText(content: string | ContentBlock[] | null | undefined, includeToolCalls = true): {
	text: string;
	charsForTokens: number;
	toolCalls: ToolCallSummary[];
} {
	if (content == null) return { text: "", charsForTokens: 0, toolCalls: [] };
	if (typeof content === "string") {
		return { text: content, charsForTokens: content.length, toolCalls: [] };
	}
	if (!Array.isArray(content)) return { text: "", charsForTokens: 0, toolCalls: [] };

	const parts: string[] = [];
	const toolCalls: ToolCallSummary[] = [];
	let charsForTokens = 0;

	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		if (block.type === "text" && typeof block.text === "string") {
			if (block.text) parts.push(block.text);
			charsForTokens += block.text.length;
		} else if (block.type === "thinking" && typeof block.thinking === "string") {
			// Thinking counts toward token estimate on assistant messages, but omit from searchable text.
			charsForTokens += block.thinking.length;
		} else if (block.type === "image") {
			parts.push("[image]");
			charsForTokens += IMAGE_ESTIMATED_CHARS;
		} else if (block.type === "toolCall" && typeof block.name === "string") {
			const args = block.arguments && typeof block.arguments === "object" ? block.arguments : {};
			toolCalls.push({ id: block.id, name: block.name, arguments: args });
			const argsJson = JSON.stringify(args);
			charsForTokens += block.name.length + argsJson.length;
			if (includeToolCalls) {
				parts.push(`[tool:${block.name}(${compactArgs(args)})]`);
			}
		}
	}

	return { text: parts.join("\n"), charsForTokens, toolCalls };
}

function compactArgs(args: Record<string, unknown>, maxLen = 180): string {
	const entries = Object.entries(args);
	if (entries.length === 0) return "";
	const pieces = entries.map(([k, v]) => {
		const raw = typeof v === "string" ? JSON.stringify(v.length > 80 ? `${v.slice(0, 80)}…` : v) : JSON.stringify(v);
		return `${k}=${raw}`;
	});
	const joined = pieces.join(", ");
	return joined.length > maxLen ? `${joined.slice(0, maxLen)}…` : joined;
}

function oneLinePreview(text: string, maxChars = 110): string {
	const single = text.replace(/\s+/g, " ").trim();
	if (!single) return "(empty)";
	return single.length > maxChars ? `${single.slice(0, maxChars - 1)}…` : single;
}

function extractFileOpsFromCall(name: string, args: Record<string, unknown> | undefined): { path: string; op: FileOpKind } | null {
	const path = typeof args?.path === "string" ? args.path.trim() : "";
	if (!path) return null;
	if (name === "read") return { path, op: "read" };
	if (name === "edit") return { path, op: "edit" };
	if (name === "write") return { path, op: "write" };
	return null;
}

function extractEntryFileOps(entry: BranchEntry, toolCalls: ToolCallSummary[]): Array<{ path: string; op: FileOpKind }> {
	const ops: Array<{ path: string; op: FileOpKind }> = [];
	for (const call of toolCalls) {
		const op = extractFileOpsFromCall(call.name, call.arguments);
		if (op) ops.push(op);
	}
	if (entry.type === "message" && entry.message?.role === "toolResult") {
		for (const call of entry.message.nestedCalls?.calls ?? []) {
			const op = extractFileOpsFromCall(call.name, call.arguments);
			if (op) ops.push(op);
		}
	}
	return ops;
}

/**
 * Compute which entry IDs belong to the active range (matching Pi's `buildContextEntries`).
 */
function computeActiveRange(entries: readonly BranchEntry[]): {
	activeIds: Set<string>;
	latestCompactionIndex: number;
	activeEdits: Map<string, BranchEntry>;
} {
	let latestCompactionIndex = -1;
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i].type === "compaction") {
			latestCompactionIndex = i;
			break;
		}
	}

	const activeEntries: BranchEntry[] = [];
	if (latestCompactionIndex < 0) {
		for (const entry of entries) activeEntries.push(entry);
	} else {
		const cmp = entries[latestCompactionIndex];
		activeEntries.push(cmp);
		let foundFirstKept = false;
		for (let i = 0; i < latestCompactionIndex; i++) {
			const entry = entries[i];
			if (entry.id === cmp.firstKeptEntryId) foundFirstKept = true;
			if (foundFirstKept && !(entry.type === "message" && entry.message?.role === "system")) {
				activeEntries.push(entry);
			}
		}
		for (let i = latestCompactionIndex + 1; i < entries.length; i++) {
			activeEntries.push(entries[i]);
		}
	}

	const activeIds = new Set<string>();
	const activeEdits = new Map<string, BranchEntry>();
	for (const entry of activeEntries) {
		activeIds.add(entry.id);
		if (entry.type === "context_edit" && entry.targetId) {
			activeEdits.set(entry.targetId, entry);
		}
	}

	return { activeIds, latestCompactionIndex, activeEdits };
}

function isTurnStarter(entryType: string, role: string): boolean {
	if (entryType === "custom_message" || entryType === "branch_summary") return true;
	return role === "user" || role === "bashExecution" || role === "custom" || role === "branchSummary";
}

function isValidCutPoint(entryType: string, role: string): boolean {
	if (entryType === "custom_message" || entryType === "branch_summary") return true;
	return (
		role === "user" ||
		role === "assistant" ||
		role === "bashExecution" ||
		role === "custom" ||
		role === "branchSummary"
	);
}

function isEditableEntry(entryType: string, role: string): boolean {
	if (entryType === "custom_message") return true;
	if (entryType === "message") {
		return role === "user" || role === "assistant" || role === "toolResult";
	}
	return false;
}

/**
 * Index a raw session branch into stable 1-based turns, compactions, and active context state.
 */
export function indexBranch(entries: readonly BranchEntry[]): BranchIndex {
	const { activeIds, latestCompactionIndex, activeEdits } = computeActiveRange(entries);
	const turns: IndexedTurn[] = [];
	const entriesById = new Map<string, IndexedEntry>();
	const entryTurnById = new Map<string, number>();
	const entryBranchIndexById = new Map<string, number>();
	const pendingEntryIds: string[] = [];
	const compactions: IndexedCompaction[] = [];

	let currentTurn: IndexedTurn | null = null;
	let activeTokensEstimated = 0;

	const openTurn = (timestamp?: string): IndexedTurn => {
		const turn: IndexedTurn = {
			number: turns.length + 1,
			timestamp,
			entries: [],
			inActiveContext: false,
			compacted: false,
			rawTokens: 0,
			activeTokens: 0,
			preview: "",
		};
		turns.push(turn);
		currentTurn = turn;
		return turn;
	};

	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		entryBranchIndexById.set(entry.id, i);

		if (entry.type === "compaction") {
			const summary = entry.summary ?? "";
			const summaryTokens = estimateCharsTokens(summary.length);
			const indexedCmp: IndexedCompaction = {
				id: entry.id,
				branchIndex: i,
				timestamp: entry.timestamp,
				firstKeptEntryId: entry.firstKeptEntryId,
				tokensBefore: entry.tokensBefore,
				summary,
				summaryTokens,
				fromHook: entry.fromHook,
				details: entry.details,
				usage: entry.usage,
			};
			compactions.push(indexedCmp);
			if (i === latestCompactionIndex) {
				activeTokensEstimated += summaryTokens;
			}
			pendingEntryIds.push(entry.id);
			continue;
		}

		if (
			entry.type !== "message" &&
			entry.type !== "custom_message" &&
			entry.type !== "branch_summary"
		) {
			pendingEntryIds.push(entry.id);
			continue;
		}

		let role = "";
		let rawText = "";
		let rawChars = 0;
		let toolCalls: ToolCallSummary[] = [];
		let toolCallId: string | undefined;
		let toolName: string | undefined;
		let isError: boolean | undefined;
		let customType: string | undefined;

		if (entry.type === "message") {
			const msg = entry.message;
			if (!msg || msg.role === "system") {
				pendingEntryIds.push(entry.id);
				continue;
			}
			if (msg.role === "bashExecution" && msg.excludeFromContext) {
				pendingEntryIds.push(entry.id);
				continue;
			}
			role = msg.role;
			if (role === "bashExecution") {
				const cmd = msg.command ?? "";
				const out = msg.output ?? "";
				rawText = `Ran \`${cmd}\`\n${out}`.trim();
				rawChars = cmd.length + out.length;
			} else {
				const parsed = contentToText(msg.content);
				rawText = parsed.text;
				rawChars = parsed.charsForTokens;
				toolCalls = parsed.toolCalls;
			}
			toolCallId = msg.toolCallId;
			toolName = msg.toolName;
			isError = msg.isError;
		} else if (entry.type === "custom_message") {
			role = "custom";
			customType = entry.customType;
			const parsed = contentToText(entry.content);
			rawText = parsed.text;
			rawChars = parsed.charsForTokens;
		} else if (entry.type === "branch_summary") {
			role = "branchSummary";
			rawText = entry.summary ?? "";
			rawChars = rawText.length;
		}

		if (!currentTurn || isTurnStarter(entry.type, role)) {
			openTurn(entry.timestamp);
		}
		const turn = currentTurn!;

		const inActiveRange = activeIds.has(entry.id);
		const compacted = latestCompactionIndex >= 0 && !inActiveRange;
		const edit = inActiveRange ? activeEdits.get(entry.id) : undefined;

		let editState: "omitted" | "replaced" | undefined;
		let activeText = inActiveRange ? rawText : "";
		let activeChars = inActiveRange ? rawChars : 0;

		if (edit) {
			if (edit.replacement === null) {
				editState = "omitted";
				activeText = "";
				activeChars = 0;
			} else if (edit.replacement) {
				editState = "replaced";
				const parsed = contentToText(edit.replacement.content);
				activeText = parsed.text;
				activeChars = parsed.charsForTokens;
			}
		}

		const inActiveContext = inActiveRange && editState !== "omitted";
		const rawTokens = estimateCharsTokens(rawChars);
		const activeTokens = inActiveContext ? estimateCharsTokens(activeChars) : 0;
		const fileOps = extractEntryFileOps(entry, toolCalls);

		const previewSource = role === "toolResult" && toolName ? `${toolName}: ${activeText || rawText}` : activeText || rawText;
		const indexed: IndexedEntry = {
			id: entry.id,
			branchIndex: i,
			turnNumber: turn.number,
			entryType: entry.type,
			role,
			timestamp: entry.timestamp,
			inActiveRange,
			inActiveContext,
			compacted,
			editState,
			rawTokens,
			activeTokens,
			rawText,
			activeText,
			preview: oneLinePreview(previewSource),
			toolCalls,
			toolCallId,
			toolName,
			isError,
			customType,
			editable: isEditableEntry(entry.type, role),
			validCutPoint: isValidCutPoint(entry.type, role),
			fileOps,
		};

		turn.entries.push(indexed);
		turn.rawTokens += rawTokens;
		turn.activeTokens += activeTokens;
		if (inActiveContext) turn.inActiveContext = true;
		if (compacted) turn.compacted = true;
		if (!turn.preview) turn.preview = oneLinePreview(rawText);

		entriesById.set(entry.id, indexed);
		entryTurnById.set(entry.id, turn.number);
		if (pendingEntryIds.length > 0) {
			for (const pendingId of pendingEntryIds) {
				entryTurnById.set(pendingId, turn.number);
			}
			pendingEntryIds.length = 0;
		}
		if (inActiveContext) activeTokensEstimated += activeTokens;
	}

	if (pendingEntryIds.length > 0 && currentTurn) {
		for (const pendingId of pendingEntryIds) {
			entryTurnById.set(pendingId, currentTurn.number);
		}
	}

	let activeFrom = Infinity;
	let activeTo = -1;
	let compactedFrom = Infinity;
	let compactedTo = -1;
	let splitTurnNumber: number | undefined;
	for (const turn of turns) {
		if (turn.inActiveContext) {
			if (turn.number < activeFrom) activeFrom = turn.number;
			if (turn.number > activeTo) activeTo = turn.number;
		}
		if (turn.compacted && turn.inActiveContext) {
			splitTurnNumber = turn.number;
		}
		if (turn.compacted && !turn.inActiveContext) {
			if (turn.number < compactedFrom) compactedFrom = turn.number;
			if (turn.number > compactedTo) compactedTo = turn.number;
		}
	}

	return {
		turns,
		entriesById,
		entryTurnById,
		entryBranchIndexById,
		compactions,
		latestCompaction: compactions.length > 0 ? compactions[compactions.length - 1] : undefined,
		activeTurnRange: activeTo >= 0 ? { from: activeFrom, to: activeTo } : null,
		compactedTurnRange: compactedTo >= 0 ? { from: compactedFrom, to: compactedTo } : null,
		splitTurnNumber,
		activeEditCount: activeEdits.size,
		activeTokensEstimated,
	};
}

/**
 * Find the turn number containing a given entry ID (or the nearest turn at/after it).
 */
export function findTurnNumberForEntry(index: BranchIndex, entryId: string): number | undefined {
	const direct = index.entriesById.get(entryId);
	if (direct) return direct.turnNumber;
	return index.entryTurnById.get(entryId);
}

/**
 * Inspect where a `firstKeptEntryId` cut falls relative to turn boundaries.
 * `isSplitTurn` is true when part of `keptFromTurn` sits before `firstKeptEntryId`
 * and part of it stays verbatim at/after `firstKeptEntryId`.
 */
export function analyzeCutPoint(
	index: BranchIndex,
	firstKeptEntryId: string | undefined,
): { keptFromTurn?: number; isSplitTurn: boolean } {
	if (!firstKeptEntryId) return { isSplitTurn: false };
	const keptFromTurn = findTurnNumberForEntry(index, firstKeptEntryId);
	if (keptFromTurn === undefined) return { isSplitTurn: false };
	const cutBranchIndex = index.entryBranchIndexById.get(firstKeptEntryId);
	const turn = index.turns.find((t) => t.number === keptFromTurn);
	const isSplitTurn = Boolean(
		cutBranchIndex !== undefined && turn && turn.entries.length > 0 && turn.entries[0].branchIndex < cutBranchIndex,
	);
	return { keptFromTurn, isSplitTurn };
}

/**
 * Search across raw session history (including compacted and edited entries).
 */
export function searchHistory(index: BranchIndex, query: string, options: SearchOptions = {}): SearchResult {
	const scope = options.scope ?? "all";
	const roleFilter = options.role ?? "all";
	const limit = Math.max(1, Math.min(options.limit ?? 15, 50));
	const contextChars = Math.max(60, Math.min(options.contextChars ?? 220, 600));
	const useRegex = Boolean(options.regex);

	const trimmed = query.trim();
	if (!trimmed) {
		return { query, regex: useRegex, scope, matches: [], totalMatches: 0, truncated: false, error: "Query is empty." };
	}

	let pattern: RegExp;
	try {
		pattern = useRegex ? new RegExp(trimmed, "gi") : new RegExp(escapeRegExp(trimmed), "gi");
	} catch (err) {
		return {
			query,
			regex: useRegex,
			scope,
			matches: [],
			totalMatches: 0,
			truncated: false,
			error: `Invalid regex: ${err instanceof Error ? err.message : String(err)}`,
		};
	}

	const matches: SearchMatch[] = [];
	let totalMatches = 0;

	for (const turn of index.turns) {
		for (const entry of turn.entries) {
			if (scope === "compacted" && !entry.compacted) continue;
			if (scope === "active" && !entry.inActiveContext) continue;
			if (roleFilter !== "all" && entry.role !== roleFilter) continue;
			if (!entry.rawText) continue;

			pattern.lastIndex = 0;
			const first = pattern.exec(entry.rawText);
			if (!first) continue;

			// Count total occurrences in this entry
			let count = 1;
			while (pattern.exec(entry.rawText) !== null) {
				count++;
				if (count > 999) break;
			}
			totalMatches++;

			if (matches.length < limit) {
				const start = Math.max(0, first.index - Math.floor(contextChars / 3));
				const end = Math.min(entry.rawText.length, start + contextChars);
				const prefix = start > 0 ? "…" : "";
				const suffix = end < entry.rawText.length ? "…" : "";
				const snippet = `${prefix}${entry.rawText.slice(start, end).replace(/\s+/g, " ").trim()}${suffix}`;
				const status: SearchMatch["status"] = entry.compacted
					? "compacted"
					: entry.editState === "omitted"
						? "omitted"
						: entry.editState === "replaced"
							? "replaced"
							: "active";

				matches.push({
					turnNumber: turn.number,
					entryId: entry.id,
					role: entry.role,
					toolName: entry.toolName,
					timestamp: entry.timestamp,
					status,
					snippet,
					matchCount: count,
				});
			}
		}
	}

	return {
		query,
		regex: useRegex,
		scope,
		matches,
		totalMatches,
		truncated: totalMatches > matches.length,
	};
}

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Read specific turns or a single entry verbatim from raw session history (bounded).
 */
export function readTurns(index: BranchIndex, options: ReadTurnsOptions = {}): ReadTurnsResult {
	const maxChars = Math.max(500, Math.min(options.maxChars ?? 16_000, 48_000));
	const includeToolResults = options.includeToolResults ?? true;
	const totalTurns = index.turns.length;

	if (options.entryId) {
		const entry = index.entriesById.get(options.entryId);
		if (!entry) {
			return {
				text: "",
				turnsShown: [],
				totalTurns,
				truncated: false,
				notFound: `Entry "${options.entryId}" not found on this session branch.`,
			};
		}
		const header = formatEntryHeader(entry);
		const body = entry.rawText || "(empty)";
		const full = `${header}\n${body}`;
		if (full.length <= maxChars) {
			return { text: full, turnsShown: [entry.turnNumber], totalTurns, truncated: false };
		}
		const cut = full.slice(0, maxChars);
		const omitted = full.length - maxChars;
		return {
			text: `${cut}\n\n[… ${omitted.toLocaleString()} more characters truncated. Increase max_chars if needed.]`,
			turnsShown: [entry.turnNumber],
			totalTurns,
			truncated: true,
		};
	}

	if (totalTurns === 0) {
		return { text: "No turns recorded yet in this session.", turnsShown: [], totalTurns: 0, truncated: false };
	}

	const from = Math.max(1, options.from ?? 1);
	const to = Math.min(totalTurns, options.to ?? Math.min(totalTurns, from + 4));
	if (from > totalTurns || from > to) {
		return {
			text: "",
			turnsShown: [],
			totalTurns,
			truncated: false,
			notFound: `Turn range ${from}–${to} is outside 1–${totalTurns}.`,
		};
	}

	const chunks: string[] = [];
	const turnsShown: number[] = [];
	let chars = 0;
	let truncated = false;

	for (const turn of index.turns) {
		if (turn.number < from || turn.number > to) continue;

		const lines: string[] = [];
		const statusLabel = turn.inActiveContext ? "active" : "compacted";
		const timePart = turn.timestamp ? ` · ${turn.timestamp}` : "";
		lines.push(`=== Turn #${turn.number} (${statusLabel}${timePart}) ===`);

		for (const entry of turn.entries) {
			if (entry.role === "toolResult" && !includeToolResults) {
				lines.push(`[toolResult ${entry.toolName ?? ""} id=${entry.id}: ${entry.rawTokens} tok — pass include_tool_results: true to read]`);
				continue;
			}
			lines.push(formatEntryHeader(entry));
			// Bound individual huge tool results when reading multi-turn ranges so one dump doesn't starve the rest.
			const perEntryLimit = from === to ? maxChars : Math.min(maxChars, 4000);
			const text = entry.rawText || "(empty)";
			if (text.length > perEntryLimit) {
				lines.push(
					`${text.slice(0, perEntryLimit)}\n[… ${text.length - perEntryLimit} more chars in entry ${entry.id}; use recall({ entry_id: "${entry.id}" }) for full text]`,
				);
			} else {
				lines.push(text);
			}
		}

		const block = lines.join("\n");
		if (chars > 0 && chars + block.length > maxChars) {
			truncated = true;
			break;
		}
		if (block.length > maxChars) {
			chunks.push(`${block.slice(0, maxChars)}\n\n[… truncated at ${maxChars.toLocaleString()} chars]`);
			turnsShown.push(turn.number);
			truncated = true;
			break;
		}
		chunks.push(block);
		turnsShown.push(turn.number);
		chars += block.length + 2;
	}

	return {
		text: chunks.join("\n\n"),
		turnsShown,
		totalTurns,
		truncated,
	};
}

function formatEntryHeader(entry: IndexedEntry): string {
	const roleLabel = entry.toolName ? `${entry.role}:${entry.toolName}` : entry.role;
	const stateParts: string[] = [`id=${entry.id}`];
	if (entry.compacted) stateParts.push("compacted");
	else if (entry.editState) stateParts.push(`active-context:${entry.editState}`);
	stateParts.push(`~${entry.rawTokens} tok`);
	return `[${roleLabel} (${stateParts.join(", ")})]`;
}

/**
 * List files read, edited, or written in the session or a turn range — on demand.
 */
export function listTouchedFiles(
	index: BranchIndex,
	options: { from?: number; to?: number; scope?: "all" | "compacted" | "active" } = {},
): FileTouchReport {
	const scope = options.scope ?? "all";
	const map = new Map<string, { ops: Set<FileOpKind>; turns: Set<number> }>();

	for (const turn of index.turns) {
		if (options.from !== undefined && turn.number < options.from) continue;
		if (options.to !== undefined && turn.number > options.to) continue;
		for (const entry of turn.entries) {
			if (scope === "compacted" && !entry.compacted) continue;
			if (scope === "active" && !entry.inActiveContext) continue;
			for (const op of entry.fileOps) {
				let rec = map.get(op.path);
				if (!rec) {
					rec = { ops: new Set(), turns: new Set() };
					map.set(op.path, rec);
				}
				rec.ops.add(op.op);
				rec.turns.add(turn.number);
			}
		}
	}

	const modified: FileTouch[] = [];
	const readOnly: FileTouch[] = [];

	for (const [path, rec] of map.entries()) {
		const turns = [...rec.turns].sort((a, b) => a - b);
		const ops = [...rec.ops].sort() as FileOpKind[];
		const touch: FileTouch = { path, ops, turns, lastTurn: turns[turns.length - 1] };
		if (rec.ops.has("edit") || rec.ops.has("write")) modified.push(touch);
		else readOnly.push(touch);
	}

	// Most recently touched first — much more useful than flat alphabetical!
	modified.sort((a, b) => b.lastTurn - a.lastTurn || a.path.localeCompare(b.path));
	readOnly.sort((a, b) => b.lastTurn - a.lastTurn || a.path.localeCompare(b.path));

	return {
		scope,
		fromTurn: options.from,
		toTurn: options.to,
		modified,
		readOnly,
		totalFiles: modified.length + readOnly.length,
	};
}

/**
 * Inspect what is currently sitting in active working context.
 */
export function inspectActiveContext(
	index: BranchIndex,
	usage?: ContextUsageSnapshot,
	topN = 12,
): ContextInspection {
	const activeEntries: IndexedEntry[] = [];
	let activeTurns = 0;
	let compactedTurns = 0;

	for (const turn of index.turns) {
		if (turn.inActiveContext) activeTurns++;
		else if (turn.compacted) compactedTurns++;
		for (const entry of turn.entries) {
			if (entry.inActiveContext) activeEntries.push(entry);
		}
	}

	activeEntries.sort((a, b) => b.activeTokens - a.activeTokens);

	return {
		usage,
		activeTokensEstimated: index.activeTokensEstimated,
		summaryTokens: index.latestCompaction?.summaryTokens ?? 0,
		totalTurns: index.turns.length,
		activeTurns,
		compactedTurns,
		activeTurnRange: index.activeTurnRange,
		compactedTurnRange: index.compactedTurnRange,
		splitTurnNumber: index.splitTurnNumber,
		activeEditCount: index.activeEditCount,
		compactionCount: index.compactions.length,
		latestCompaction: index.latestCompaction,
		largestEntries: activeEntries.slice(0, topN).map((entry) => ({
			id: entry.id,
			turnNumber: entry.turnNumber,
			role: entry.role,
			toolName: entry.toolName,
			tokens: entry.activeTokens,
			editState: entry.editState,
			preview: entry.preview,
		})),
	};
}

/**
 * Validate a proposed `context_edit` and expand paired tool results when omitting
 * a tool-calling assistant message so provider message invariants are preserved.
 */
export function validateContextEdit(
	index: BranchIndex,
	targetId: string,
	replacement: string | null,
): ContextEditValidation {
	const target = index.entriesById.get(targetId);
	if (!target) {
		return { ok: false, error: `Entry "${targetId}" was not found in this session.` };
	}
	if (!target.inActiveRange) {
		return {
			ok: false,
			error: `Entry "${targetId}" (Turn #${target.turnNumber}) is already outside active context (compacted away).`,
		};
	}
	if (!target.editable) {
		return {
			ok: false,
			error: `Entry "${targetId}" (${target.entryType}/${target.role}) cannot be edited with context_edit.`,
		};
	}
	if (replacement === null && target.editState === "omitted") {
		return { ok: false, error: `Entry "${targetId}" is already omitted from active context.` };
	}

	const turn = index.turns[target.turnNumber - 1];

	// Protect toolCall <-> toolResult pairing on providers.
	if (target.role === "toolResult" && replacement === null) {
		const parentAssistant = turn?.entries.find(
			(e) =>
				e.role === "assistant" &&
				e.inActiveContext &&
				target.toolCallId !== undefined &&
				e.toolCalls.some((c) => c.id === target.toolCallId),
		);
		if (parentAssistant) {
			return {
				ok: false,
				error:
					`Cannot omit toolResult "${targetId}" while its parent assistant toolCall ("${parentAssistant.id}") stays in context — ` +
					`providers reject dangling tool calls. Either pass a short replacement string (e.g. "[Collapsed: …]") to shrink just this result, ` +
					`or omit "${parentAssistant.id}" to drop the entire tool-call step together.`,
			};
		}
	}

	if (target.role === "assistant" && target.toolCalls.length > 0) {
		const callIds = new Set(target.toolCalls.map((c) => c.id).filter((id): id is string => Boolean(id)));
		const pairedResults = (turn?.entries ?? []).filter(
			(e) => e.role === "toolResult" && e.inActiveContext && e.toolCallId !== undefined && callIds.has(e.toolCallId),
		);

		if (replacement !== null && pairedResults.length > 0) {
			return {
				ok: false,
				error:
					`Entry "${targetId}" is an assistant message with ${pairedResults.length} active toolResult(s) (${pairedResults.map((r) => r.id).join(", ")}). ` +
					`Replacing it with plain text would drop its toolCall blocks and orphan those results. ` +
					`Instead, replace the heavy toolResult entry directly, or omit "${targetId}" (replacement: null) to drop the whole step with its paired results.`,
			};
		}

		if (replacement === null) {
			const drafts: ContextEditDraft[] = [
				{ type: "context_edit", targetId: target.id, replacement: null },
				...pairedResults.map((r) => ({ type: "context_edit" as const, targetId: r.id, replacement: null })),
			];
			const freed = target.activeTokens + pairedResults.reduce((sum, r) => sum + r.activeTokens, 0);
			return {
				ok: true,
				drafts,
				pairedToolResultIds: pairedResults.map((r) => r.id),
				estimatedTokensFreed: freed,
				target,
			};
		}
	}

	const newTokens = replacement === null ? 0 : estimateCharsTokens(replacement.length);
	return {
		ok: true,
		drafts: [
			{
				type: "context_edit",
				targetId: target.id,
				replacement: replacement === null ? null : { content: replacement },
			},
		],
		pairedToolResultIds: [],
		estimatedTokensFreed: target.activeTokens - newTokens,
		target,
	};
}

/**
 * Resolve a valid `firstKeptEntryId` for voluntary compaction.
 */
export function resolveCutPoint(
	index: BranchIndex,
	options: { keepFromTurn?: number; keepFromEntryId?: string },
): { ok: true; entryId: string; turnNumber: number } | { ok: false; error: string } {
	if (options.keepFromEntryId) {
		const entry = index.entriesById.get(options.keepFromEntryId);
		if (!entry) return { ok: false, error: `Entry "${options.keepFromEntryId}" was not found.` };
		if (!entry.inActiveRange) {
			return { ok: false, error: `Entry "${options.keepFromEntryId}" is already compacted.` };
		}
		if (!entry.validCutPoint) {
			return {
				ok: false,
				error: `Entry "${options.keepFromEntryId}" (${entry.role}) is not a valid cut point — cannot cut at a toolResult.`,
			};
		}
		return { ok: true, entryId: entry.id, turnNumber: entry.turnNumber };
	}

	if (options.keepFromTurn !== undefined) {
		const turn = index.turns[options.keepFromTurn - 1];
		if (!turn) {
			return { ok: false, error: `Turn #${options.keepFromTurn} does not exist (session has ${index.turns.length} turns).` };
		}
		const firstValid = turn.entries.find((e) => e.inActiveRange && e.validCutPoint);
		if (!firstValid) {
			return {
				ok: false,
				error: `Turn #${options.keepFromTurn} has no active cut-point entries left in context.`,
			};
		}
		return { ok: true, entryId: firstValid.id, turnNumber: turn.number };
	}

	return { ok: false, error: "Neither keepFromTurn nor keepFromEntryId was specified." };
}
