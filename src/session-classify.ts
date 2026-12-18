import type { ManagedSessionRow, SessionFilterMode, SessionGroup, SessionRowStatus } from "./types.js";
import { relativeTime } from "./session-summary.js";

/**
 * 多维 Session 分类引擎。
 * 支持四种分类模式：runtime（运行状态）、model（模型）、time（时间）、pin（置顶优先）。
 *
 * 每个模式返回一个有序列表：每组带 label 和 rows，组的顺序已排好。
 */

const DAY_MS = 86_400_000;

/** 按运行状态分组：运行中 → 等待中 → 已完成/错误 → 最近文件 → 其他。 */
export function groupByRuntime(rows: ManagedSessionRow[]): SessionGroup[] {
	const groups: SessionGroup[] = [];
	const buckets: { label: string; test: (r: ManagedSessionRow) => boolean; rows: ManagedSessionRow[] }[] = [
		{ label: "▶ Running", test: (r): boolean => r.status === "running" || r.isStreaming === true, rows: [] },
		{ label: "⏳ Waiting", test: (r): boolean => r.status === "waiting" || r.status === "queued", rows: [] },
		{ label: "✓ Done", test: (r): boolean => isDoneStatus(r.status), rows: [] },
		{ label: "○ Recent", test: (r): boolean => r.source === "recent-file", rows: [] },
	];
	for (const row of rows) {
		for (const bucket of buckets) {
			if (bucket.test(row)) {
				bucket.rows.push(row);
				break;
			}
		}
	}
	for (const bucket of buckets) {
		if (bucket.rows.length > 0) groups.push({ label: bucket.label, rows: sortByUpdatedAtDesc(bucket.rows) });
	}
	return groups;
}

/** 按模型分组，同 model 的放一组。 */
export function groupByModel(rows: ManagedSessionRow[]): SessionGroup[] {
	const map = new Map<string, ManagedSessionRow[]>();
	for (const row of rows) {
		const key = row.model || "Unknown";
		const list = map.get(key);
		if (list) list.push(row);
		else map.set(key, [row]);
	}
	const entries = Array.from(map.entries()).sort((a, b) => b[1].length - a[1].length);
	return entries.map(([model, modelRows]) => ({
		label: model,
		rows: sortByUpdatedAtDesc(modelRows),
	}));
}

/** 按时间分组：今天 / 本周内 / 更早。 */
export function groupByTime(rows: ManagedSessionRow[]): SessionGroup[] {
	const now = Date.now();
	const dayStart = new Date();
	dayStart.setHours(0, 0, 0, 0);
	const todayStart = dayStart.getTime();
	const weekStart = todayStart - 6 * DAY_MS;

	const buckets: { label: string; test: (r: ManagedSessionRow) => boolean; rows: ManagedSessionRow[] }[] = [
		{ label: "Today", test: (r) => (r.updatedAt || 0) >= todayStart, rows: [] },
		{ label: "This week", test: (r) => (r.updatedAt || 0) >= weekStart, rows: [] },
		{ label: "Older", test: () => true, rows: [] },
	];
	for (const row of rows) {
		for (const bucket of buckets) {
			if (bucket.test(row)) {
				bucket.rows.push(row);
				break;
			}
		}
	}
	return buckets
		.filter((b) => b.rows.length > 0)
		.map((b) => ({ label: b.label, rows: sortByUpdatedAtDesc(b.rows) }));
}

/** 置顶优先：Pinned 排最前，其余按时间排。 */
export function groupByPin(rows: ManagedSessionRow[]): SessionGroup[] {
	const pinned = rows.filter((r) => r.pinned);
	const unpinned = rows.filter((r) => !r.pinned);
	const groups: SessionGroup[] = [];
	if (pinned.length > 0) groups.push({ label: "📌 Pinned", rows: sortByUpdatedAtDesc(pinned) });
	if (unpinned.length > 0) groups.push({ label: "All sessions", rows: sortByUpdatedAtDesc(unpinned) });
	return groups;
}

/** 根据 filter mode 分发分组。 */
export function classifyRows(rows: ManagedSessionRow[], mode: SessionFilterMode): SessionGroup[] {
	switch (mode) {
		case "model":
			return groupByModel(rows);
		case "time":
			return groupByTime(rows);
		case "pin":
			return groupByPin(rows);
		case "runtime":
		default:
			return groupByRuntime(rows);
	}
}

/** 生成一行可读的相对时间标签。 */
export function timeLabel(row: ManagedSessionRow): string {
	if (row.source === "current-pi") return "current";
	return relativeTime(row.updatedAt);
}

function sortByUpdatedAtDesc(rows: ManagedSessionRow[]): ManagedSessionRow[] {
	return [...rows].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function isDoneStatus(status: SessionRowStatus): boolean {
	return status === "error" || status === "aborted" || status === "complete";
}