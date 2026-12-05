import fs from "node:fs";
import path from "node:path";
import type { PendingPick, StateFile, ThreadRecord } from "./types.ts";

export class StateStore {
  private readonly filePath: string;
  private state: StateFile;

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, "state.json");
    this.state = this.load();
  }

  private load(): StateFile {
    if (!fs.existsSync(this.filePath)) return { threads: {}, pending: {} };
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<StateFile>;
      return {
        threads: parsed.threads && typeof parsed.threads === "object" ? parsed.threads : {},
        pending: parsed.pending && typeof parsed.pending === "object" ? parsed.pending : {},
      };
    } catch {
      return { threads: {}, pending: {} };
    }
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, this.filePath);
  }

  getThread(threadId: number): ThreadRecord | undefined {
    return this.state.threads[String(threadId)];
  }

  findByAddress(address: string): ThreadRecord | undefined {
    return Object.values(this.state.threads).find((t) => t.terminal_addr === address);
  }

  allThreads(): ThreadRecord[] {
    return Object.values(this.state.threads);
  }

  upsertThread(rec: ThreadRecord): void {
    rec.updated_at = new Date().toISOString();
    this.state.threads[String(rec.thread_id)] = rec;
    this.save();
  }

  getPending(threadId: number): PendingPick | undefined {
    return this.state.pending[String(threadId)];
  }

  setPending(pending: PendingPick): void {
    this.state.pending[String(pending.thread_id)] = pending;
    this.save();
  }

  deletePending(threadId: number): void {
    if (this.state.pending[String(threadId)]) {
      delete this.state.pending[String(threadId)];
      this.save();
    }
  }
}
