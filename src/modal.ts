import {
	CURSOR_MARKER,
	Key,
	decodeKittyPrintable,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	type Component,
	type Focusable,
} from "@earendil-works/pi-tui";
import { classifyRows } from "./session-classify.js";
import { relativeTime } from "./session-summary.js";
import type { SessionStatsReport } from "./session-stats.js";
import { formatBytes } from "./session-stats.js";
import type { ManagedSessionRow, SessionFilterMode, SessionGroup, TranscriptEntry } from "./types.js";

type AgentsModalBg = "customMessageBg" | "selectedBg";

export interface AgentsModalTheme {
	fg(name: string, text: string): string;
	bg?: (name: AgentsModalBg, text: string) => string;
	bold(text: string): string;
}

interface AgentsModalOptions {
	theme: AgentsModalTheme;
	getRows: () => ManagedSessionRow[];
	onCreate: (prompt: string) => void;
	onOpen: (rowId: string) => void;
	onAbort: (rowId: string) => void;
	onClose: () => void;
	onInvalidate?: () => void;
	onRename?: (rowId: string, name: string) => void;
	onPin?: (rowId: string, pinned: boolean) => void;
	onDelete?: (rowId: string) => void;
	getStatsReport?: () => SessionStatsReport | undefined;
	onRefreshStats?: () => void;
	maxVisibleRows?: number | (() => number);
	maxPromptLines?: number | (() => number);
	maxHeightLines?: number | (() => number);
}

const FILTER_MODES: SessionFilterMode[] = ["runtime", "model", "time", "pin", "stats"];
const FILTER_LABELS: Record<SessionFilterMode, string> = {
	runtime: "Runtime",
	model: "Model",
	time: "Time",
	pin: "Pinned",
	stats: "Stats",
};

export class AgentsModalComponent implements Component, Focusable {
	focused = false;
	private selectedIndex = 0;
	private prompt = "";
	private mode: "list" | "detail" = "list";
	private detailRowId: string | undefined;
	private detailScrollOffset = 0;
	private detailFollow = true;
	private lastDetailLineCount = 0;
	private lastDetailViewportHeight = 1;
	private filterMode: SessionFilterMode = "runtime";
	private renameInput = "";
	private renamingRowId: string | undefined;
	private statsSelectedIndex = 0;
	private statsConfirmDelete = false;

	constructor(private readonly options: AgentsModalOptions) {}

	render(width: number): string[] {
		const innerWidth = Math.max(20, width - 4);
		const rows = this.rows();

		if (this.mode === "detail") return this.renderDetail(innerWidth);

		if (this.renamingRowId) return this.renderRename(innerWidth);

		if (this.filterMode === "stats") return this.renderStats(innerWidth);

		const wrappedPromptLines = this.promptInputLines(innerWidth, this.maxPromptLines());
		const groups = classifyRows(rows, this.filterMode);
		const flattened = flattenGroups(groups);
		const layout = this.listLayout(flattened.length, wrappedPromptLines.length);
		const visibleStart = Math.max(0, this.selectedIndex - layout.listLines + 1);
		const visibleRows = flattened.slice(visibleStart, visibleStart + layout.listLines);

		const running = rows.filter((r) => r.status === "running" || r.isStreaming).length;
		const waiting = rows.filter((r) => r.status === "waiting" || r.status === "queued").length;
		const recent = rows.filter((r) => r.source === "recent-file").length;
		const pinned = rows.filter((r) => r.pinned).length;

		const lines: string[] = [
			`┌ ${this.options.theme.fg("accent", "Agents")} ${"─".repeat(Math.max(0, innerWidth - 8))}┐`,
			this.line(this.buildHeader(running, waiting, recent, pinned), innerWidth),
			this.line(this.buildFilterBar(innerWidth), innerWidth),
			`├${"─".repeat(innerWidth + 2)}┤`,
		];

		if (flattened.length === 0) {
			lines.push(this.line(this.options.theme.fg("dim", "No sessions yet."), innerWidth));
		} else {
			let rowIdx = 0;
			let currentGroupIdx = 0;
			for (let gi = 0; gi < groups.length; gi++) {
				const group = groups[gi];
				const groupEndIdx = rowIdx + group.rows.length;

				if (rowIdx >= visibleStart + layout.listLines && rowIdx >= groupEndIdx) continue;

				const groupVisibleStart = Math.max(visibleStart, rowIdx);
				const groupVisibleEnd = Math.min(visibleStart + layout.listLines, groupEndIdx);

				if (groupVisibleStart < groupVisibleEnd || rowIdx === visibleStart) {
					const isCurrentGroup = gi === currentGroupIdx;
					const headerStyle = isCurrentGroup
						? this.options.theme.fg("accent", this.options.theme.bold(group.label))
						: this.options.theme.fg("dim", this.options.theme.bold(group.label));
					lines.push(this.line(headerStyle, innerWidth));
				}

				for (let ri = groupVisibleStart; ri < groupVisibleEnd; ri++) {
					const row = flattened[ri];
					const globalIdx = ri;
					const selected = globalIdx === this.selectedIndex;
					const marker = selected ? ">" : " ";
					const icon = row.source === "current-pi" ? "◆" : row.source === "recent-file" ? "○" : row.status === "running" || row.isStreaming ? "●" : "○";
					const statusSpan = statusSpanFor(row, this.options.theme);
					const pinMark = row.pinned ? "📌" : " ";
					const displayTitle = row.customName || row.title;
					const modelTag = row.model ? `[${row.model}]` : "";
					const timeTag = row.source !== "current-pi" ? relativeTime(row.updatedAt) : "";

					const singleLine = `${marker} ${pinMark}${icon} ${displayTitle}${modelTag ? " " + modelTag : ""}${statusSpan}${timeTag ? " " + timeTag : ""}`;
					if (selected) {
						lines.push(this.line(this.options.theme.fg("accent", singleLine), innerWidth));
						const detail = row.activeTool
							? `tool: ${row.activeTool}`
							: (row.lastAnswer || row.assistantPreview || row.promptPreview || "").trim();
						if (detail) lines.push(this.line(this.indentLine(this.options.theme.fg("accent", detail), innerWidth), innerWidth));
					} else {
						lines.push(this.line(singleLine, innerWidth));
					}
				}

				rowIdx = groupEndIdx;
				currentGroupIdx = gi;
			}

			// pad remaining lines
			const usedLines = lines.length - 4; // subtract header + separator
			const needed = layout.listLines;
			for (let i = usedLines + (groups.length); i < needed + groups.length; i++) {
				lines.push(this.line("", innerWidth));
			}
		}

		if (this.prompt) {
			lines.push(`├${"─".repeat(innerWidth + 2)}┤`);
			for (const promptLine of wrappedPromptLines) lines.push(this.line(promptLine, innerWidth));
		}
		lines.push(this.line(this.options.theme.fg("dim", "Tab 分类 · r 重命名 · p 置顶 · ↑↓ 选择 · Enter 创建/打开 · → 详情 · Esc 关闭"), innerWidth));
		lines.push(`└${"─".repeat(innerWidth + 2)}┘`);
		return lines.map((line) => this.opaqueLine(line, width));
	}

	private buildHeader(running: number, waiting: number, recent: number, pinned: number): string {
		const parts: string[] = [];
		if (running > 0) parts.push(`${this.options.theme.fg("warning", `${running} running`)}`);
		if (waiting > 0) parts.push(`${this.options.theme.fg("dim", `${waiting} waiting`)}`);
		if (recent > 0) parts.push(`${this.options.theme.fg("dim", `${recent} recent`)}`);
		if (pinned > 0) parts.push(`${this.options.theme.fg("accent", `${pinned} pinned`)}`);
		if (parts.length === 0) return "";
		return parts.join(" · ");
	}

	private buildFilterBar(innerWidth: number): string {
		const tabs: string[] = [];
		for (const mode of FILTER_MODES) {
			const active = mode === this.filterMode;
			const label = FILTER_LABELS[mode];
			const styled = active
				? this.options.theme.fg("accent", `[${label}]`)
				: this.options.theme.fg("dim", ` ${label} `);
			tabs.push(styled);
		}
		let bar = tabs.join(" · ");
		bar += this.options.theme.fg("dim", " Tab switch");
		return truncateToWidth(bar, innerWidth, "", true);
	}

	private renderRename(innerWidth: number): string[] {
		const row = this.rows().find((r) => r.id === this.renamingRowId);
		if (!row) {
			this.renamingRowId = undefined;
			this.renameInput = "";
			return this.render(innerWidth + 4);
		}
		const current = row.customName || "";
		const lines: string[] = [
			`┌ ${this.options.theme.fg("accent", "Rename session")} ${"─".repeat(Math.max(0, innerWidth - 20))}┐`,
			this.line(this.options.theme.fg("dim", `ID: ${row.id.slice(0, 40)}`), innerWidth),
			this.line("", innerWidth),
		];
		const label = "Name: ";
		const input = this.renameInput + (this.focused ? CURSOR_MARKER : "");
		const inputLine = `${label}${input}`;
		lines.push(this.line(inputLine, innerWidth));
		lines.push(`├${"─".repeat(innerWidth + 2)}┤`);
		lines.push(this.line(this.options.theme.fg("dim", "Enter save · Esc cancel · clear to unpin name"), innerWidth));
		lines.push(`└${"─".repeat(innerWidth + 2)}┘`);
		return lines.map((line) => this.opaqueLine(line, innerWidth + 4));
	}

	private renderStats(innerWidth: number): string[] {
		const report = this.options.getStatsReport?.();
		if (!report) {
			const loading = [
				`┌ ${this.options.theme.fg("accent", "Session Stats")} ${"─".repeat(Math.max(0, innerWidth - 16))}┐`,
				this.line(this.options.theme.fg("dim", "Scanning sessions..."), innerWidth),
				`└${"—".repeat(innerWidth + 2)}┘`,
			];
			return loading.map((line) => this.opaqueLine(line, innerWidth + 4));
		}

		const selectedCount = Math.min(10, report.outliers.length);
		this.statsSelectedIndex = Math.min(this.statsSelectedIndex, Math.max(0, selectedCount - 1));

		if (this.statsConfirmDelete && this.statsSelectedIndex < report.outliers.length) {
			const target = report.outliers[this.statsSelectedIndex];
			const confirmLines = [
				`┌ ${this.options.theme.fg("error", "Delete session?")} ${"─".repeat(Math.max(0, innerWidth - 24))}┐`,
				this.line(truncateToWidth(target.title || target.id, innerWidth, "", true), innerWidth),
				this.line(`  ${formatBytes(target.fileBytes)} · ${target.model} · ${target.createdAt ? new Date(target.createdAt).toLocaleDateString() : "?"}`, innerWidth),
				this.line("", innerWidth),
				this.line(this.options.theme.fg("dim", "Backup will be saved to sessions-backup/ before deletion."), innerWidth),
				this.line("", innerWidth),
				this.line(this.options.theme.fg("accent", "y delete · n cancel"), innerWidth),
				`└${"—".repeat(innerWidth + 2)}┘`,
			];
			return confirmLines.map((line) => this.opaqueLine(line, innerWidth + 4));
		}

		const lines: string[] = [];
		lines.push(`┌ ${this.options.theme.fg("accent", "Session Stats")} ${"─".repeat(Math.max(0, innerWidth - 16))}┐`);
		lines.push(this.line(`${this.options.theme.fg("accent", report.totalSessions.toString())} sessions · ${formatBytes(report.totalBytes)} · ${report.totalMessages} msgs`, innerWidth));
		lines.push(`├${"—".repeat(innerWidth + 2)}┤`);

		lines.push(this.line(this.options.theme.fg("dim", "By Model"), innerWidth));
		for (const m of report.byModel.slice(0, 5)) {
			lines.push(this.line(`  ${m.label}: ${m.count} sessions · ${formatBytes(m.bytes)} · ${m.messages} msgs`, innerWidth));
		}
		lines.push(this.line("", innerWidth));

		lines.push(this.line(this.options.theme.fg("dim", "By Date"), innerWidth));
		for (const d of report.byDate) {
			lines.push(this.line(`  ${d.label}: ${d.count} sessions · ${formatBytes(d.bytes)}`, innerWidth));
		}
		lines.push(this.line("", innerWidth));

		lines.push(this.line(this.options.theme.fg("dim", "By Size"), innerWidth));
		for (const s of report.bySize) {
			lines.push(this.line(`  ${s.label}: ${s.count} sessions · ${formatBytes(s.bytes)}`, innerWidth));
		}
		lines.push(this.line("", innerWidth));

		const outliers = report.outliers.slice(0, 10);
		lines.push(this.line(this.options.theme.fg("dim", "Top 10 largest sessions (↑↓ select · d delete · r refresh)"), innerWidth));
		for (let i = 0; i < outliers.length; i++) {
			const o = outliers[i];
			const date = o.createdAt ? new Date(o.createdAt).toLocaleDateString() : "?";
			const title = truncateToWidth(o.title || o.id, Math.max(1, innerWidth - 32), "…", true);
			const selected = i === this.statsSelectedIndex;
			const marker = selected ? ">" : " ";
			const line = `${marker} ${formatBytes(o.fileBytes).padEnd(10)} ${title} ${this.options.theme.fg("dim", date)}`;
			lines.push(this.line(selected ? this.options.theme.fg("accent", line) : line, innerWidth));
		}

		lines.push(`├${"—".repeat(innerWidth + 2)}┤`);
		lines.push(this.line(this.options.theme.fg("dim", "Tab switch · ↑↓ select · d delete · r refresh · Esc close"), innerWidth));
		lines.push(`└${"—".repeat(innerWidth + 2)}┘`);
		return lines.map((line) => this.opaqueLine(line, innerWidth + 4));
	}

	private handleStatsInput(data: string): void {
		if (this.statsConfirmDelete) {
			if (data === "y" || matchesKey(data, Key.enter)) {
				const report = this.options.getStatsReport?.();
				if (report && this.statsSelectedIndex < report.outliers.length) {
					const target = report.outliers[this.statsSelectedIndex];
					this.options.onDelete?.(target.id);
				}
				this.statsConfirmDelete = false;
			} else if (data === "n" || matchesKey(data, Key.escape)) {
				this.statsConfirmDelete = false;
			}
			this.invalidate();
			return;
		}

		if (matchesKey(data, Key.up)) {
			this.statsSelectedIndex = Math.max(0, this.statsSelectedIndex - 1);
		} else if (matchesKey(data, Key.down)) {
			this.statsSelectedIndex = Math.min(9, this.statsSelectedIndex + 1);
		} else if (data === "d") {
			this.statsConfirmDelete = true;
		} else if (data === "r") {
			this.options.onRefreshStats?.();
		} else if (matchesKey(data, Key.escape)) {
			this.options.onClose();
		}
		this.invalidate();
	}

	handleInput(data: string): void {
		if (this.filterMode === "stats") {
			this.handleStatsInput(data);
			return;
		}

		if (this.mode === "detail") {
			this.handleDetailInput(data);
			this.invalidate();
			return;
		}

		if (this.renamingRowId) {
			this.handleRenameInput(data);
			this.invalidate();
			return;
		}

		const rows = this.rows();
		if (matchesKey(data, Key.up)) {
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
		} else if (matchesKey(data, Key.down)) {
			this.selectedIndex = Math.min(Math.max(0, rows.length - 1), this.selectedIndex + 1);
		} else if (matchesKey(data, Key.escape)) {
			this.options.onClose();
		} else if (matchesKey(data, Key.backspace)) {
			this.prompt = Array.from(this.prompt).slice(0, -1).join("");
		} else if (matchesKey(data, Key.enter)) {
			const prompt = this.prompt.trim();
			if (prompt) {
				this.prompt = "";
				this.options.onCreate(prompt);
			} else {
				this.openSelected(rows);
			}
		} else if (matchesKey(data, Key.right)) {
			this.openSelected(rows);
		} else if (matchesKey(data, "tab")) {
			const idx = FILTER_MODES.indexOf(this.filterMode);
			this.filterMode = FILTER_MODES[(idx + 1) % FILTER_MODES.length];
			this.selectedIndex = 0;
		} else if (data === "r") {
			const row = this.flattenedRow(this.selectedIndex);
			if (row) {
				this.renamingRowId = row.id;
				this.renameInput = row.customName || "";
			}
		} else if (data === "p") {
			const row = this.flattenedRow(this.selectedIndex);
			if (row) {
				this.options.onPin?.(row.id, !row.pinned);
			}
		} else {
			const printable = printableInput(data);
			if (printable) this.prompt += printable;
		}

		this.invalidate();
	}

	private handleRenameInput(data: string): void {
		if (matchesKey(data, Key.escape)) {
			this.renamingRowId = undefined;
			this.renameInput = "";
		} else if (matchesKey(data, Key.enter)) {
			if (this.renamingRowId) {
				this.options.onRename?.(this.renamingRowId, this.renameInput);
			}
			this.renamingRowId = undefined;
			this.renameInput = "";
		} else if (matchesKey(data, Key.backspace)) {
			this.renameInput = Array.from(this.renameInput).slice(0, -1).join("");
		} else {
			const printable = printableInput(data);
			if (printable) this.renameInput += printable;
		}
	}

	private openSelected(rows: ManagedSessionRow[]): void {
		const row = this.flattenedRow(this.selectedIndex);
		if (!row) return;
		if (isRunningSdkRow(row)) {
			this.mode = "detail";
			this.detailRowId = row.id;
			this.resetDetailScroll(row);
			return;
		}
		this.options.onOpen(row.id);
	}

	private handleDetailInput(data: string): void {
		const row = this.detailRow();
		if (matchesKey(data, Key.left)) {
			this.mode = "list";
			this.detailRowId = undefined;
			this.resetDetailScroll();
		} else if (matchesKey(data, Key.escape)) {
			this.options.onClose();
		} else if (matchesKey(data, Key.up)) {
			this.scrollDetailUp(1);
		} else if (matchesKey(data, Key.down)) {
			this.scrollDetailDown(1);
		} else if (isHomeKey(data)) {
			this.scrollDetailToTop();
		} else if (isEndKey(data)) {
			this.scrollDetailToBottom();
		} else if (data === "a" && row) {
			this.options.onAbort(row.id);
		} else if (data === "o" && row && !isRunningSdkRow(row)) {
			this.options.onOpen(row.id);
		} else if (data === "p" && row) {
			this.options.onPin?.(row.id, !row.pinned);
		}
	}

	private renderDetail(innerWidth: number): string[] {
		const row = this.detailRow();
		if (!row) {
			this.mode = "list";
			this.detailRowId = undefined;
			return this.render(innerWidth + 4);
		}

		const frameWidth = innerWidth + 4;
		const title = row.customName || row.title;
		const titleDisplay = truncateToWidth(title, Math.max(1, innerWidth - 1), "…", true);
		const maxHeight = this.maxHeightLines();
		const lines = [
			`┌ ${this.options.theme.fg("accent", titleDisplay)} ${"─".repeat(Math.max(0, innerWidth - visibleCellCount(titleDisplay) - 2))}┐`,
			this.line(row.activeTool ? `${row.status} · tool: ${row.activeTool}` : row.status, innerWidth),
		];
		if (row.model) {
			lines.push(this.line(this.options.theme.fg("dim", `Model: ${row.model}`), innerWidth));
		}
		if (row.createdAt) {
			lines.push(this.line(this.options.theme.fg("dim", `Created: ${new Date(row.createdAt).toLocaleString()}`), innerWidth));
		}
		lines.push(`├${"─".repeat(innerWidth + 2)}┤`);
		const viewportHeight = maxHeight ? Math.max(1, maxHeight - lines.length - 3) : 6;
		const transcriptLines = this.transcriptLines(row, innerWidth);
		this.lastDetailLineCount = transcriptLines.length;
		this.lastDetailViewportHeight = viewportHeight;
		const viewport = this.detailViewport(transcriptLines.length, viewportHeight);
		const visibleTranscriptLines = transcriptLines.slice(viewport.start, viewport.end);
		for (const transcriptLine of visibleTranscriptLines) lines.push(this.line(transcriptLine, innerWidth));
		if (maxHeight) {
			while (lines.length < maxHeight - 3) lines.push(this.line("", innerWidth));
		}
		lines.push(`├${"─".repeat(innerWidth + 2)}┤`);
		const range = transcriptLines.length > 0 ? ` · ${viewport.start + 1}-${viewport.end}/${transcriptLines.length}` : "";
		const scrollHelp = this.detailFollow ? "↑ scroll" : "↑↓ scroll · End follow latest";
		lines.push(this.line(this.options.theme.fg("dim", `${scrollHelp}${range} · a abort · o open · p pin · ← back · Esc close`), innerWidth));
		lines.push(`└${"─".repeat(innerWidth + 2)}┘`);
		return lines.map((line) => this.opaqueLine(line, frameWidth));
	}

	private detailViewport(total: number, height: number): { start: number; end: number; offset: number; maxOffset: number } {
		const maxOffset = Math.max(0, total - height);
		const offset = this.detailFollow ? 0 : Math.min(this.detailScrollOffset, maxOffset);
		if (offset !== this.detailScrollOffset) this.detailScrollOffset = offset;
		if (offset === 0) this.detailFollow = true;
		const end = Math.max(0, total - offset);
		const start = Math.max(0, end - height);
		return { start, end, offset, maxOffset };
	}

	private scrollDetailUp(lines: number): void {
		this.detailFollow = false;
		this.detailScrollOffset = Math.max(0, this.detailScrollOffset + lines);
	}

	private scrollDetailDown(lines: number): void {
		this.detailScrollOffset = Math.max(0, this.detailScrollOffset - lines);
		if (this.detailScrollOffset === 0) this.detailFollow = true;
	}

	private scrollDetailToBottom(): void {
		this.detailScrollOffset = 0;
		this.detailFollow = true;
	}

	private scrollDetailToTop(): void {
		this.detailScrollOffset = Math.max(0, this.lastDetailLineCount - this.lastDetailViewportHeight);
		this.detailFollow = false;
	}

	private resetDetailScroll(_row?: ManagedSessionRow): void {
		this.detailScrollOffset = 0;
		this.detailFollow = true;
	}

	private transcriptLines(row: ManagedSessionRow, width: number): string[] {
		const entries = row.transcript?.filter((entry) => entry.text.trim() || entry.title?.trim()) ?? [];
		if (entries.length === 0) {
			return this.wrapText(row.assistantPreview || row.errorMessage || row.promptPreview || "No output yet.", width);
		}

		const lines: string[] = [];
		for (const entry of entries) {
			if (lines.length > 0) lines.push("");
			const label = this.transcriptLabel(entry);
			const text = entry.text || "";
			const firstPrefix = label ? `${label} ` : "";
			const wrapped = this.wrapText(text || entry.title || "", width, firstPrefix, label ? " ".repeat(visibleCellCount(firstPrefix)) : "");
			lines.push(...wrapped);
		}
		return lines;
	}

	private transcriptLabel(entry: TranscriptEntry): string {
		if (entry.kind === "user") return this.options.theme.fg("accent", this.options.theme.bold("You:"));
		if (entry.kind === "assistant") return this.options.theme.bold("Assistant:");
		if (entry.kind === "error") return this.options.theme.fg("error", this.options.theme.bold("Error:"));
		if (entry.kind === "notice") return this.options.theme.fg("dim", "Notice:");
		const title = entry.title ? ` ${entry.title}` : "";
		const status = entry.status ? ` ${entry.status}` : "";
		return this.options.theme.fg("dim", `Tool${title}${status}:`);
	}

	private wrapText(text: string, width: number, firstPrefix = "", continuationPrefix = ""): string[] {
		const sourceLines = text.split(/\r?\n/);
		const wrapped: string[] = [];
		for (const sourceLine of sourceLines) {
			let remaining = sourceLine || "";
			let prefix = firstPrefix;
			do {
				const available = Math.max(1, width - visibleCellCount(prefix));
				const chars = Array.from(remaining);
				const chunk = chars.slice(0, available).join("");
				wrapped.push(`${prefix}${chunk}`);
				remaining = chars.slice(available).join("");
				prefix = continuationPrefix;
			} while (remaining.length > 0);
			firstPrefix = continuationPrefix;
		}
		return wrapped.length ? wrapped : [firstPrefix];
	}

	private detailRow(): ManagedSessionRow | undefined {
		return this.rows().find((row) => row.id === this.detailRowId);
	}

	private rows(): ManagedSessionRow[] {
		return this.options.getRows();
	}

	/** 获取当前 filter mode 下的扁平化行（用于选中索引定位）。 */
	private flattenedRow(index: number): ManagedSessionRow | undefined {
		const groups = classifyRows(this.rows(), this.filterMode);
		const flattened = flattenGroups(groups);
		return flattened[index];
	}

	private clampSelection(rowCount: number): void {
		this.selectedIndex = Math.min(Math.max(0, this.selectedIndex), Math.max(0, rowCount - 1));
	}

	private listLayout(rowCount: number, wrappedPromptLineCount: number): { listLines: number; promptLines: number } {
		const maxHeight = this.maxHeightLines();
		const configuredRows = this.optionNumber(this.options.maxVisibleRows) ?? (maxHeight ? Number.POSITIVE_INFINITY : 5);
		if (!maxHeight) {
			return {
				listLines: Math.max(1, Math.min(rowCount || 1, configuredRows)),
				promptLines: Math.max(1, wrappedPromptLineCount),
			};
		}

		// 8 overhead: top border + header + filter + sep + bottom-sep + prompt + help + bottom
		// 1 extra for selected row's detail line
		const overhead = 9;
		const promptLines = this.prompt
			? Math.max(1, Math.min(wrappedPromptLineCount, maxHeight - overhead))
			: 0;
		const listLines = Math.max(1, Math.min(configuredRows, maxHeight - overhead - promptLines));
		return { listLines, promptLines };
	}

	private promptInputLines(width: number, maxLines = this.maxPromptLines()): string[] {
		const label = "New session: ";
		const continuation = " ".repeat(label.length);
		const firstWidth = Math.max(1, width - label.length);
		const continuationWidth = Math.max(1, width - continuation.length);
		const prompt = this.prompt || this.options.theme.fg("dim", "Type prompt…");
		const cursor = this.prompt ? "▌" : "";
		const chars = Array.from(`${prompt}${cursor}`);
		const wrapped: string[] = [];
		let index = 0;
		let first = true;
		do {
			const prefix = first ? label : continuation;
			const chunkWidth = first ? firstWidth : continuationWidth;
			const chunk = chars.slice(index, index + chunkWidth).join("");
			wrapped.push(`${prefix}${chunk}`);
			index += chunkWidth;
			first = false;
		} while (index < chars.length);
		if (this.prompt && this.focused) {
			const lastLine = wrapped[wrapped.length - 1];
			wrapped[wrapped.length - 1] = `${lastLine.slice(0, -1)}${CURSOR_MARKER}${lastLine.slice(-1)}`;
		}
		return wrapped.slice(-maxLines);
	}

	private maxPromptLines(): number {
		return Math.max(1, Math.min(10, this.optionNumber(this.options.maxPromptLines) ?? 10));
	}

	private maxHeightLines(): number | undefined {
		const configured = this.optionNumber(this.options.maxHeightLines);
		return configured === undefined ? undefined : Math.max(8, configured);
	}

	private optionNumber(option: number | (() => number) | undefined): number | undefined {
		const value = typeof option === "function" ? option() : option;
		if (value === undefined || !Number.isFinite(value)) return undefined;
		return Math.max(1, Math.floor(value));
	}

	private line(content: string, width: number): string {
		const singleLineContent = content.replace(/[\r\n\t]+/g, " ");
		const text = truncateToWidth(singleLineContent, width, "…", true);
		return this.padLine(`│ ${this.padLine(text, width)} │`, width + 4);
	}

	private indentLine(content: string, width: number): string {
		const singleLineContent = content.replace(/[\r\n\t]+/g, " ");
		const text = truncateToWidth(singleLineContent, width - 4, "…", true);
		return this.padLine(`│     ${this.padLine(text, width - 4)} │`, width + 4);
	}

	private opaqueLine(line: string, width: number): string {
		const padded = this.padLine(line, width);
		const bg = this.backgroundParts();
		if (!bg) return padded;
		return `${bg.open}${padded.replaceAll("\x1b[0m", `\x1b[0m${bg.open}`)}${bg.close}`;
	}

	private backgroundParts(): { open: string; close: string } | undefined {
		const sentinel = "__PI_AGENTS_MODAL_BG__";
		const wrapped =
			this.options.theme.bg?.("customMessageBg", sentinel) ?? this.options.theme.bg?.("selectedBg", sentinel);
		if (!wrapped) return undefined;
		const index = wrapped.indexOf(sentinel);
		if (index === -1) return undefined;
		return { open: wrapped.slice(0, index), close: wrapped.slice(index + sentinel.length) };
	}

	private padLine(line: string, width: number, pad = " "): string {
		return `${line}${pad.repeat(Math.max(0, width - visibleWidth(line)))}`;
	}

	invalidate(): void {
		this.options.onInvalidate?.();
	}
}

/** 将 SessionGroup[] 展平为 ManagedSessionRow[]。 */
function flattenGroups(groups: SessionGroup[]): ManagedSessionRow[] {
	return groups.flatMap((g) => g.rows);
}

function printableInput(data: string): string | undefined {
	const kitty = decodeKittyPrintable(data);
	if (kitty) return kitty;
	if (data.length === 1 && data >= " " && data !== "\x7f") return data;
	return undefined;
}

function isHomeKey(data: string): boolean {
	return data === "\u001b[H" || data === "\u001b[1~" || data === "\u001b[7~";
}

function isEndKey(data: string): boolean {
	return data === "\u001b[F" || data === "\u001b[4~" || data === "\u001b[8~";
}

function isRunningSdkRow(row: ManagedSessionRow): boolean {
	return row.source === "sdk-live" && (row.isStreaming === true || row.status === "running" || row.status === "queued" || row.status === "aborting");
}

/** 状态着色标签：running▶黄 / idle✓绿 / error✗红 / 其他暗色。 */
function statusSpanFor(row: ManagedSessionRow, theme: AgentsModalTheme): string {
	const label = (text: string, color: string) => theme.fg(color, text);
	if (row.source === "current-pi") return row.isStreaming ? label("  ▶ running", "warning") : label("  ◆ current", "dim");
	if (row.status === "running" || row.status === "waiting" || row.status === "queued") return label("  ▶ running", "warning");
	if (row.status === "error") return label("  ✗ error", "error");
	if (row.status === "aborted" || row.status === "aborting") return label("  ⊘ aborted", "dim");
	if (row.status === "complete") return label("  ✓ idle", "success");
	return label("  ○ idle", "dim"); // recent-file
}

function visibleCellCount(text: string): number {
	return text.replace(/\u001b\[[0-9;]*m/g, "").length;
}