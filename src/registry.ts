import {
	DefaultResourceLoader,
	SessionManager,
	SettingsManager,
	createAgentSession,
	getAgentDir,
	type CreateAgentSessionResult,
	type ExtensionCommandContext,
	type ExtensionContext,
	type ResourceLoader,
	type SessionInfo,
} from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { applySessionEvent } from "./reducers.js";
import { summarizeSessionFile } from "./session-summary.js";
import { SessionMetaStore } from "./session-meta.js";
import { backupSession } from "./session-stats.js";
import { appendErrorTranscript, initializePromptTranscript } from "./transcript.js";
import { buildReport, scanAllSessions, type SessionStat, type SessionStatsReport } from "./session-stats.js";
import type { ManagedSessionRow, RegistryListener, SessionRowStatus } from "./types.js";

interface RegistryOptions {
	listSessions?: (cwd: string) => Promise<SessionInfo[]>;
	createSession?: typeof createAgentSession;
	createSessionManager?: (cwd: string) => unknown;
}

export class AgentsSessionRegistry {
	private readonly rows = new Map<string, ManagedSessionRow>();
	private readonly listeners = new Set<RegistryListener>();
	private readonly listSessions: (cwd: string) => Promise<SessionInfo[]>;
	private readonly createSession: typeof createAgentSession;
	private readonly createSessionManager: (cwd: string) => unknown;
	private readonly metaStore: SessionMetaStore;

	constructor(options: RegistryOptions = {}) {
		this.listSessions = options.listSessions ?? ((cwd) => SessionManager.list(cwd));
		this.createSession = options.createSession ?? createAgentSession;
		this.createSessionManager = options.createSessionManager ?? ((cwd) => SessionManager.create(cwd));
		this.metaStore = new SessionMetaStore();
	}

	subscribe(listener: RegistryListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	getRows(): ManagedSessionRow[] {
		return Array.from(this.rows.values()).sort(compareRows);
	}

	getRow(id: string): ManagedSessionRow | undefined {
		return this.rows.get(id);
	}

	refreshCurrent(ctx: Pick<ExtensionContext, "isIdle">): void {
		const isIdle = ctx.isIdle();
		const meta = this.metaStore.get("current");
		this.rows.set("current", {
			id: "current",
			source: "current-pi",
			title: meta?.customName || "Current Pi session",
			status: isIdle ? "current" : "running",
			updatedAt: Date.now(),
			isStreaming: !isIdle,
			customName: meta?.customName,
			pinned: meta?.pinned,
		});
		this.notify();
	}

	async refreshRecent(cwd: string): Promise<void> {
		const sessions = await this.listSessions(cwd);
		const liveSessionFiles = new Set(
			Array.from(this.rows.values())
				.filter((row) => row.source === "sdk-live" && row.sessionFile)
				.map((row) => row.sessionFile as string),
		);

		for (const row of Array.from(this.rows.values())) {
			if (row.source === "recent-file") this.rows.delete(row.id);
		}

		for (const info of sessions) {
			if (liveSessionFiles.has(info.path)) continue;
			const id = `recent:${info.path}`;
			const summary = summarizeSessionFile(info.path);
			const model = extractModelFromJsonl(info.path);
			const meta = this.metaStore.get(id);
			this.rows.set(id, {
				id,
				source: "recent-file",
				sessionFile: info.path,
				title: meta?.customName || summary?.topic || recentTitle(info),
				promptPreview: info.firstMessage || undefined,
				status: "recent",
				updatedAt: info.modified.getTime(),
				messageCount: info.messageCount,
				createdAt: summary?.createdAt,
				model,
				recentQA: summary?.recentQA,
				lastQuestion: summary?.lastQuestion,
				lastAnswer: summary?.lastAnswer,
				customName: meta?.customName,
				pinned: meta?.pinned,
			});
		}

		this.notify();
	}

	/** 重命名 session（自定义名称，优先于标题显示）。 */
	renameSession(id: string, name: string): void {
		const row = this.rows.get(id);
		if (!row) return;
		const trimmed = name.trim();
		const meta = this.metaStore.get(id) ?? {};
		if (trimmed) {
			meta.customName = trimmed;
			this.metaStore.set(id, meta);
			row.customName = trimmed;
			row.title = trimmed;
		} else {
			delete meta.customName;
			this.metaStore.set(id, meta);
			row.customName = undefined;
			// title 恢复为自动提取的主题
			if (row.source === "recent-file" && row.sessionFile) {
				const summary = summarizeSessionFile(row.sessionFile);
				row.title = summary?.topic || "Recent session";
			}
		}
		this.notify();
	}

	/** 置顶/取消置顶。 */
	pinSession(id: string, pinned: boolean): void {
		const row = this.rows.get(id);
		if (!row) return;
		const meta = this.metaStore.get(id) ?? {};
		meta.pinned = pinned;
		this.metaStore.set(id, meta);
		row.pinned = pinned;
		this.notify();
	}

	disposeAll(): void {
		for (const row of this.rows.values()) {
			if (!row.sdk) continue;
			row.sdk.unsubscribe();
			row.sdk.session.dispose();
			row.sdk = undefined;
			row.isStreaming = false;
			row.activeTool = undefined;
			if (row.status === "running" || row.status === "queued" || row.status === "aborting") row.status = "aborted";
		}
		this.notify();
	}

	async abortSession(id: string): Promise<void> {
		const row = this.rows.get(id);
		if (!row?.sdk || row.sdk.session.isStreaming === false) return;

		row.status = "aborting";
		row.updatedAt = Date.now();
		this.notify();

		try {
			await row.sdk.session.abort();
			row.status = "aborted";
			row.errorMessage = undefined;
		} catch (error) {
			row.status = "error";
			row.errorMessage = error instanceof Error ? error.message : String(error);
		} finally {
			row.isStreaming = row.sdk.session.isStreaming;
			row.activeTool = undefined;
			row.updatedAt = Date.now();
			this.notify();
		}
	}

	async startBackgroundSession(prompt: string, ctx: Pick<ExtensionCommandContext, "cwd" | "model" | "modelRegistry">): Promise<void> {
		const sessionManager = this.createSessionManager(ctx.cwd);
		const resourceLoader = await createNoExtensionsResourceLoader(ctx.cwd);
		const result = (await this.createSession({
			cwd: ctx.cwd,
			sessionManager: sessionManager as never,
			model: ctx.model,
			modelRegistry: ctx.modelRegistry,
			resourceLoader,
		})) as CreateAgentSessionResult;
		const { session } = result;
		const now = Date.now();
		const modelName = ctx.model?.id || "Unknown";
		const row: ManagedSessionRow = {
			id: session.sessionId,
			source: "sdk-live",
			sessionFile: session.sessionFile,
			title: titleFromPrompt(prompt),
			promptPreview: prompt,
			status: "queued",
			updatedAt: now,
			isStreaming: session.isStreaming,
			transcript: initializePromptTranscript(prompt, now),
			transcriptVersion: 1,
			model: modelName,
		};
		const unsubscribe = session.subscribe((event) => {
			applySessionEvent(row, event);
			if (row.status === "waiting" || row.status === "complete" || row.status === "aborted" || row.status === "error") {
				row.isStreaming = false;
			} else {
				row.isStreaming = session.isStreaming || row.isStreaming;
			}
			this.notify();
		});
		row.sdk = { session, unsubscribe };
		this.rows.set(row.id, row);
		this.notify();

		void session.prompt(prompt, { source: "extension" }).catch((error: unknown) => {
			row.status = "error";
			row.errorMessage = error instanceof Error ? error.message : String(error);
			appendErrorTranscript(row, row.errorMessage);
			row.isStreaming = false;
			row.activeTool = undefined;
			row.updatedAt = Date.now();
			this.notify();
		});
	}

	/** flush 元数据到磁盘。 */
	flushMeta(): void {
		this.metaStore.flush();
	}

	/** 删除 session 文件（先备份到 sessions-backup/）。 */
	deleteSession(id: string): boolean {
		const row = this.rows.get(id);
		let filePath = row?.sessionFile;
		// stats 视图传入的 id 可能是 recent:/path 或 live:/path
		if (!filePath && (id.startsWith("recent:") || id.startsWith("live:"))) {
			filePath = id.slice(id.indexOf(":") + 1);
		}
		if (!filePath || !existsSync(filePath)) return false;
		try {
			backupSession(filePath);
			unlinkSync(filePath);
			this.rows.delete(id);
			this.metaStore.delete(id);
			this.notify();
			return true;
		} catch {
			return false;
		}
	}

	/** 扫描所有 session 文件，返回统计信息。 */
	async scanAllSessionStats(): Promise<SessionStat[]> {
		return scanAllSessions();
	}

	/** 构建聚合统计报告。 */
	async buildStatsReport(): Promise<SessionStatsReport> {
		const stats = await this.scanAllSessionStats();
		return buildReport(stats);
	}

	private notify(): void {
		for (const listener of this.listeners) listener();
	}
}

function recentTitle(info: SessionInfo): string {
	return info.name || info.firstMessage || info.id || "Recent session";
}

function titleFromPrompt(prompt: string): string {
	const firstLine = prompt.trim().split(/\r?\n/, 1)[0] || "Background session";
	return firstLine.length > 48 ? `${firstLine.slice(0, 47)}…` : firstLine;
}

async function createNoExtensionsResourceLoader(cwd: string): Promise<ResourceLoader> {
	const agentDir = getAgentDir();
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager: SettingsManager.create(cwd, agentDir),
		noExtensions: true,
	});
	await loader.reload();
	return loader;
}

function compareRows(left: ManagedSessionRow, right: ManagedSessionRow): number {
	const groupDelta = rowGroup(left) - rowGroup(right);
	if (groupDelta !== 0) return groupDelta;
	return right.updatedAt - left.updatedAt;
}

function rowGroup(row: ManagedSessionRow): number {
	if (row.pinned) return -1;
	if (row.source === "current-pi") return 0;
	if (row.source === "sdk-live" && (row.status === "running" || row.isStreaming)) return 1;
	if (row.source === "sdk-live" && isWaitingStatus(row.status)) return 2;
	if (row.source === "sdk-live" && isDoneStatus(row.status)) return 3;
	if (row.source === "recent-file") return 4;
	return 5;
}

function isWaitingStatus(status: SessionRowStatus): boolean {
	return status === "waiting" || status === "queued";
}

function isDoneStatus(status: SessionRowStatus): boolean {
	return status === "error" || status === "aborted" || status === "complete";
}

/** 从 session JSONL 提取 model 名（读 model_change 或 assistant message）。 */
function extractModelFromJsonl(file: string): string | undefined {
	if (!existsSync(file)) return undefined;
	try {
		const raw = readFileSync(file, "utf-8").split("\n");
		for (const line of raw.slice(0, 50)) {
			if (!line.trim()) continue;
			try {
				const entry = JSON.parse(line);
				if (entry.type === "model_change" && entry.modelId) return String(entry.modelId);
				if (entry.type === "message" && entry.message?.role === "assistant" && entry.message.model) {
					return String(entry.message.model);
				}
			} catch {
				continue;
			}
		}
	} catch {
		/* ignore */
	}
	return undefined;
}