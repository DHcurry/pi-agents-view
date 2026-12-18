import { existsSync, readFileSync, statSync } from "node:fs";
import type { SessionQA } from "./types.js";

/**
 * Resume 信息提取（纯规则，不用 LLM）：
 * 从 Pi session JSONL 中提取 主题 / 时间 / 进展 / 最近问答摘要，
 * 供 /agents 列表行与 resume 视图展示。
 */

export interface SessionSummary {
	createdAt: number;
	lastActiveAt: number;
	/** user + assistant 消息总数 */
	messageCount: number;
	/** 主题启发式（《》书名号 → 「主题：」标记 → 短首条消息 → 回答首句） */
	topic: string;
	lastQuestion: string;
	lastAnswer: string;
	recentQA: SessionQA[];
}

const MAX_RECENT_ROUNDS = 3;
const QUESTION_PREVIEW = 160;
const ANSWER_PREVIEW = 240;
const TOPIC_MAX = 60;
/** 单个 session 最多解析的行数（防超大文件拖慢列表） */
const MAX_LINES = 50_000;

export function summarizeSessionFile(file: string): SessionSummary | undefined {
	if (!existsSync(file)) return undefined;

	let createdAt = 0;
	let lastActiveAt = 0;
	let messageCount = 0;
	let firstUser = "";
	let lastUser = "";
	const rounds: SessionQA[] = [];
	let pending: string | null = null;

	try {
		const raw = readHeadLines(file, MAX_LINES);
		for (const line of raw) {
			if (!line.trim()) continue;
			let entry: { type?: string; timestamp?: string; message?: { role?: string; content?: unknown } };
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			if (entry.type === "session") {
				const h = Date.parse(entry.timestamp || "");
				if (h) createdAt = h;
				continue;
			}
			const ts = entry.timestamp ? Date.parse(entry.timestamp) : 0;
			if (ts) {
				if (!createdAt || ts < createdAt) createdAt = ts;
				if (!lastActiveAt || ts > lastActiveAt) lastActiveAt = ts;
			}
			if (entry.type !== "message" || !entry.message) continue;
			const role = entry.message.role;
			if (role !== "user" && role !== "assistant") continue;
			const text = messageText(entry.message.content);
			if (!text) continue;
			messageCount++;
			if (role === "user") {
				if (!firstUser) firstUser = text;
				lastUser = text;
				pending = text;
			} else if (pending !== null) {
				rounds.push({ question: truncateSummary(pending, QUESTION_PREVIEW), answer: truncateSummary(text, ANSWER_PREVIEW) });
				if (rounds.length > MAX_RECENT_ROUNDS) rounds.shift();
				pending = null;
			}
		}
	} catch {
		return undefined;
	}

	if (messageCount === 0 && createdAt === 0) return undefined;

	const last = rounds.length ? rounds[rounds.length - 1] : { question: "", answer: "" };
	return {
		createdAt: createdAt || statFallback(file) || Date.now(),
		lastActiveAt,
		messageCount,
		topic: truncateSummary(topicFrom(firstUser, lastUser, last.answer, last.question), TOPIC_MAX),
		lastQuestion: last.question,
		lastAnswer: last.answer,
		recentQA: rounds,
	};
}

/** 截断摘要：压缩空白后截取前 max 字符（纯规则）。 */
export function truncateSummary(s: string, max: number): string {
	const t = (s || "").trim().replace(/\s+/g, " ");
	return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** 相对时间："just now" / "5m ago" / "3h ago" / "2d ago"。 */
export function relativeTime(ts: number, now = Date.now()): string {
	const delta = Math.max(0, now - ts);
	if (delta < 60_000) return "just now";
	if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}m ago`;
	if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)}h ago`;
	return `${Math.floor(delta / 86_400_000)}d ago`;
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	return content
		.filter((c): c is { type: string; text: string } => Boolean(c) && typeof c === "object" && (c as { type?: string }).type === "text")
		.map((c) => (typeof c.text === "string" ? c.text : ""))
		.join("")
		.trim();
}

function topicFrom(firstUser: string, lastUser: string, answer: string, question: string): string {
	const titleFrom = (s: string) =>
		Array.from(s.matchAll(/《([^《》\n]{1,40})》/g)).slice(0, 2).map((m) => `《${m[1]}》`).join(" ");
	const titles = titleFrom(lastUser) || titleFrom(answer);
	const subjectMatch = lastUser.match(/主题[：:]\s*([^\n]{2,60})/);
	const answerHead = answer ? answer.split(/[。！？\n]/)[0] : "";
	return (
		titles ||
		subjectMatch?.[1] ||
		(firstUser && firstUser.trim().length <= 120 ? firstUser : "") ||
		answerHead ||
		lastUser ||
		question
	);
}

function readHeadLines(file: string, maxLines: number): string[] {
	const raw = readFileSync(file, "utf-8");
	const lines = raw.split("\n");
	return lines.length > maxLines ? lines.slice(-maxLines) : lines;
}

function statFallback(file: string): number {
	try {
		return statSync(file).mtimeMs;
	} catch {
		return 0;
	}
}