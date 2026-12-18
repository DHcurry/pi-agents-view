import type { AgentSession } from "@earendil-works/pi-coding-agent";

export type SessionRowStatus =
	| "current"
	| "running"
	| "waiting"
	| "queued"
	| "complete"
	| "error"
	| "aborting"
	| "aborted"
	| "recent";

export type SessionRowSource = "current-pi" | "sdk-live" | "recent-file";

export type TranscriptEntryKind = "user" | "assistant" | "tool" | "tool-result" | "notice" | "error";

export interface TranscriptEntry {
	id?: string;
	kind: TranscriptEntryKind;
	title?: string;
	text: string;
	status?: "running" | "complete" | "error";
	createdAt?: number;
	updatedAt?: number;
}

/** Resume 视图中的一轮问答摘要（纯规则提取，不用 LLM）。 */
export interface SessionQA {
	question: string;
	answer: string;
}

/** 过滤/分类维度 */
export type SessionFilterMode = "runtime" | "model" | "time" | "pin" | "stats";

export interface SessionMetaEntry {
	customName?: string;
	pinned?: boolean;
}

export interface ManagedSessionRow {
	id: string;
	source: SessionRowSource;
	sessionFile?: string;
	title: string;
	promptPreview?: string;
	assistantPreview?: string;
	activeTool?: string;
	status: SessionRowStatus;
	updatedAt: number;
	messageCount?: number;
	errorMessage?: string;
	isStreaming?: boolean;
	/** Resume 增强信息（recent-file 行从 JSONL 提取，不用 LLM） */
	createdAt?: number;
	/** 从 JSONL 提取的模型名 */
	model?: string;
	recentQA?: SessionQA[];
	lastQuestion?: string;
	lastAnswer?: string;
	/** 用户自定义名称（优先于 title 显示） */
	customName?: string;
	/** 置顶标记 */
	pinned?: boolean;
	transcript?: TranscriptEntry[];
	transcriptVersion?: number;

	sdk?: {
		session: AgentSession;
		unsubscribe: () => void;
	};
}

/** 分类视图中的一个分组 */
export interface SessionGroup {
	label: string;
	rows: ManagedSessionRow[];
}

export type RegistryListener = () => void;
