import { existsSync, readdirSync, readFileSync, statSync, mkdirSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { summarizeSessionFile } from "./session-summary.js";
import type { SessionSummary } from "./session-summary.js";

function fileSize(filePath: string): number {
	try {
		return statSync(filePath).size;
	} catch {
		return 0;
	}
}

/** 单个 session 的统计指标。 */
export interface SessionStat {
	id: string;
	cwd: string;
	title: string;
	model: string;
	createdAt: number;
	lastActiveAt: number;
	messageCount: number;
	fileBytes: number;
	source: "live" | "recent";
}

/** 聚合后的统计报告。 */
export interface SessionStatsReport {
	totalSessions: number;
	totalBytes: number;
	totalMessages: number;
	byCwd: { label: string; count: number; bytes: number; messages: number }[];
	byModel: { label: string; count: number; bytes: number; messages: number }[];
	byDate: { label: string; count: number; bytes: number; messages: number }[];
	bySize: { label: string; count: number; bytes: number }[];
	outliers: SessionStat[];
}

/** 扫描所有 session 文件，收集统计信息。 */
export async function scanAllSessions(): Promise<SessionStat[]> {
	const stats: SessionStat[] = [];
	const seen = new Set<string>();

	// 1. Live SDK sessions
	try {
		const cwd = process.cwd();
		const liveSessions = await SessionManager.list(cwd);
		for (const info of liveSessions) {
			const id = info.path;
			if (seen.has(id)) continue;
			seen.add(id);
			const summary = summarizeSessionFile(info.path);
			let model = "Unknown";
			try {
				const raw = readFileSync(info.path, "utf-8").split("\n");
				for (const line of raw.slice(0, 50)) {
					if (!line.trim()) continue;
					try {
						const entry = JSON.parse(line);
						if (entry.type === "model_change" && entry.modelId) {
							model = String(entry.modelId);
							break;
						}
						if (entry.type === "message" && entry.message?.role === "assistant" && entry.message.model) {
							model = String(entry.message.model);
							break;
						}
					} catch {
						continue;
					}
				}
			} catch {
				/* ignore */
			}
			stats.push({
				id: `live:${info.path}`,
				cwd: info.cwd || cwd,
				title: summary?.topic || info.name || info.firstMessage || "Session",
				model,
				createdAt: summary?.createdAt || 0,
				lastActiveAt: summary?.lastActiveAt || info.modified.getTime(),
				messageCount: summary?.messageCount || info.messageCount || 0,
				fileBytes: fileSize(info.path),
				source: "live",
			});
		}
	} catch {
		/* no live sessions */
	}

	// 2. Recent files from all cwds
	try {
		const agentDir = process.env.PI_CODE_AGENT_DIR || join(process.env.HOME || process.env.USERPROFILE || "~", ".pi", "agent");
		const sessionsRoot = join(agentDir, "sessions");
		if (!existsSync(sessionsRoot)) return stats;

		const cwds = readdirSync(sessionsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
		for (const cwdDir of cwds) {
			const cwdPath = cwdDir.name.replace(/^--/, "").replace(/--/g, "\\").replace(/-$/, "");
			const files = readdirSync(join(sessionsRoot, cwdDir.name)).filter((f) => f.endsWith(".jsonl"));
			for (const file of files) {
				const fullPath = join(sessionsRoot, cwdDir.name, file);
				if (seen.has(fullPath)) continue;
				seen.add(fullPath);

				const summary = summarizeSessionFile(fullPath);
				let model = "Unknown";
				try {
					const raw = readFileSync(fullPath, "utf-8").split("\n");
					for (const line of raw.slice(0, 50)) {
						if (!line.trim()) continue;
						try {
							const entry = JSON.parse(line);
							if (entry.type === "model_change" && entry.modelId) {
								model = String(entry.modelId);
								break;
							}
							if (entry.type === "message" && entry.message?.role === "assistant" && entry.message.model) {
								model = String(entry.message.model);
								break;
							}
						} catch {
							continue;
						}
					}
				} catch {
					/* ignore */
				}

				stats.push({
					id: `recent:${fullPath}`,
					cwd: cwdPath,
					title: summary?.topic || file,
					model,
					createdAt: summary?.createdAt || 0,
					lastActiveAt: summary?.lastActiveAt || 0,
					messageCount: summary?.messageCount || 0,
					fileBytes: fileSize(fullPath),
					source: "recent",
				});
			}
		}
	} catch {
		/* ignore */
	}

	return stats;
}

/** 聚合统计报告。 */
export function buildReport(stats: SessionStat[]): SessionStatsReport {
	const totalBytes = stats.reduce((s, r) => s + r.fileBytes, 0);
	const totalMessages = stats.reduce((s, r) => s + r.messageCount, 0);

	const byCwdMap = new Map<string, { count: number; bytes: number; messages: number }>();
	for (const r of stats) {
		const key = r.cwd || "(unknown)";
		const entry = byCwdMap.get(key) ?? { count: 0, bytes: 0, messages: 0 };
		entry.count++;
		entry.bytes += r.fileBytes;
		entry.messages += r.messageCount;
		byCwdMap.set(key, entry);
	}

	const byModelMap = new Map<string, { count: number; bytes: number; messages: number }>();
	for (const r of stats) {
		const key = r.model || "Unknown";
		const entry = byModelMap.get(key) ?? { count: 0, bytes: 0, messages: 0 };
		entry.count++;
		entry.bytes += r.fileBytes;
		entry.messages += r.messageCount;
		byModelMap.set(key, entry);
	}

	const now = Date.now();
	const dayStart = new Date();
	dayStart.setHours(0, 0, 0, 0);
	const todayStart = dayStart.getTime();
	const weekStart = todayStart - 6 * 86_400_000;
	const monthStart = todayStart - 29 * 86_400_000;

	const byDateMap = new Map<string, { count: number; bytes: number; messages: number }>();
	for (const r of stats) {
		const ts = r.lastActiveAt || r.createdAt;
		let bucket: string;
		if (ts >= todayStart) bucket = "Today";
		else if (ts >= weekStart) bucket = "This week";
		else if (ts >= monthStart) bucket = "This month";
		else bucket = "Older";
		const entry = byDateMap.get(bucket) ?? { count: 0, bytes: 0, messages: 0 };
		entry.count++;
		entry.bytes += r.fileBytes;
		entry.messages += r.messageCount;
		byDateMap.set(bucket, entry);
	}

	const bySizeMap = new Map<string, { count: number; bytes: number }>();
	for (const r of stats) {
		let bucket: string;
		if (r.fileBytes > 5_000_000) bucket = "> 5MB";
		else if (r.fileBytes > 1_000_000) bucket = "1-5MB";
		else if (r.fileBytes > 100_000) bucket = "100KB-1MB";
		else if (r.fileBytes > 10_000) bucket = "10-100KB";
		else bucket = "< 10KB";
		const entry = bySizeMap.get(bucket) ?? { count: 0, bytes: 0 };
		entry.count++;
		entry.bytes += r.fileBytes;
		bySizeMap.set(bucket, entry);
	}

	// Outliers: top 10 by size
	const outliers = [...stats].sort((a, b) => b.fileBytes - a.fileBytes).slice(0, 10);

	return {
		totalSessions: stats.length,
		totalBytes,
		totalMessages,
		byCwd: Array.from(byCwdMap.entries())
			.sort((a, b) => b[1].bytes - a[1].bytes)
			.map(([label, v]) => ({ label, ...v })),
		byModel: Array.from(byModelMap.entries())
			.sort((a, b) => b[1].count - a[1].count)
			.map(([label, v]) => ({ label, ...v })),
		byDate: Array.from(byDateMap.entries())
			.sort((a, b) => {
				const order = ["Today", "This week", "This month", "Older"];
				return order.indexOf(a[0]) - order.indexOf(b[0]);
			})
			.map(([label, v]) => ({ label, ...v })),
		bySize: Array.from(bySizeMap.entries()).map(([label, v]) => ({ label, ...v })),
		outliers,
	};
}

/** 格式化字节数为人类可读字符串。 */
export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 备份 session 文件到 .bak 目录。 */
export function backupSession(filePath: string): string {
	const backupDir = join(process.env.HOME || process.env.USERPROFILE || ".", ".pi", "agent", "sessions-backup");
	mkdirSync(backupDir, { recursive: true });
	const backupPath = join(backupDir, `${Date.now()}-${filePath.replace(/[\\/:]/g, "_")}.bak`);
	try {
		copyFileSync(filePath, backupPath);
		return backupPath;
	} catch {
		return "";
	}
}