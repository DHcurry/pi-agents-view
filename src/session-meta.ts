import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { SessionMetaEntry } from "./types.js";

const META_FILE = "agents-view-meta.json";

/** 持久化自定义名称和置顶状态到 agent 目录下的 JSON 文件。 */
export class SessionMetaStore {
	private data = new Map<string, SessionMetaEntry>();
	private filePath: string;
	private dirty = false;

	constructor() {
		const agentDir = getAgentDir();
		this.filePath = join(agentDir, META_FILE);
		this.load();
	}

	get(sessionId: string): SessionMetaEntry | undefined {
		return this.data.get(sessionId);
	}

	set(sessionId: string, entry: SessionMetaEntry): void {
		this.data.set(sessionId, entry);
		this.dirty = true;
	}

	delete(sessionId: string): void {
		if (this.data.delete(sessionId)) {
			this.dirty = true;
		}
	}

	/** 批量保存所有脏数据。 */
	flush(): void {
		if (!this.dirty) return;
		try {
			const obj: Record<string, SessionMetaEntry> = {};
			for (const [id, entry] of this.data) {
				if (entry) obj[id] = entry;
			}
			mkdirSync(join(getAgentDir()), { recursive: true });
			writeFileSync(this.filePath, JSON.stringify(obj, null, 2), "utf-8");
			this.dirty = false;
		} catch {
			/* 静默失败 */
		}
	}

	private load(): void {
		if (!existsSync(this.filePath)) return;
		try {
			const raw = readFileSync(this.filePath, "utf-8");
			const obj = JSON.parse(raw) as Record<string, SessionMetaEntry>;
			for (const [id, entry] of Object.entries(obj)) {
				if (entry) this.data.set(id, entry);
			}
		} catch {
			/* 损坏的文件忽略 */
		}
	}
}