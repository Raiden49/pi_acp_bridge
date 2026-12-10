import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

import { isApprovalMode, type ApprovalMode } from "./approvals.js";
import { TIMESTAMPED_SESSION_FILE } from "./session-metadata.js";

export interface SessionRecord { cwd: string; sessionFile: string; pending?: boolean; approvalMode?: ApprovalMode; nativeId?: string; deleted?: boolean }

export class SessionIndex {
  constructor(private path = join(getAgentDir(), "acp-sessions.json")) {}

  private async read(): Promise<Record<string, SessionRecord>> {
    let raw: string;
    try { raw = await readFile(this.path, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.values(value).some((entry) =>
      !entry || typeof entry.cwd !== "string" || !isAbsolute(entry.cwd) ||
      typeof entry.sessionFile !== "string" || !isAbsolute(entry.sessionFile) ||
      (entry.pending !== undefined && typeof entry.pending !== "boolean") ||
      (entry.deleted !== undefined && typeof entry.deleted !== "boolean") ||
      (entry.nativeId !== undefined && typeof entry.nativeId !== "string") ||
      (entry.approvalMode !== undefined && !isApprovalMode(entry.approvalMode)))) throw new Error("Invalid session index");
    return value as Record<string, SessionRecord>;
  }

  async entries() { return this.read(); }

  async get(id: string) {
    const entries = await this.read();
    return Object.hasOwn(entries, id) ? entries[id] : undefined;
  }

  async set(id: string, record: SessionRecord) {
    await this.update((entries) => { entries[id] = record; });
  }

  async delete(id: string, nativeId?: string) {
    return this.update(async (entries) => {
      const record = Object.hasOwn(entries, id) ? entries[id] : undefined;
      if (!record) return false;
      // Keep the index on failure; a missing JSONL is already deleted.
      await rm(record.sessionFile, { force: true });
      // pi-subagents stores child session transcripts beside the parent JSONL in
      // a sibling directory with the same timestamped stem. Only remove real
      // directories matching Pi's session naming, never symlinks or arbitrary paths.
      if (TIMESTAMPED_SESSION_FILE.test(basename(record.sessionFile))) {
        const childDir = record.sessionFile.slice(0, -".jsonl".length);
        const stats = await lstat(childDir).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        });
        if (stats?.isDirectory()) await rm(childDir, { recursive: true, force: true });
      }
      const native = nativeId ?? record.nativeId ?? id;
      // Keep a lightweight tombstone: copied JSONLs must not resurrect a deleted
      // session in later lists, including after a bridge restart.
      for (const [alias, entry] of Object.entries(entries)) {
        if (resolve(entry.sessionFile) === resolve(record.sessionFile) || entry.nativeId === native) {
          entries[alias] = { ...entry, nativeId: native, deleted: true };
        }
      }
      entries[native] = { ...record, nativeId: native, deleted: true };
      return true;
    });
  }

  private async update<T>(change: (entries: Record<string, SessionRecord>) => T | Promise<T>): Promise<T> {
    await mkdir(dirname(this.path), { recursive: true });
    // SQLite owns the OS lock; crashes release it without guessing an owner's liveness.
    // Keep this coordination file: unlinking it could create two independent lock domains.
    const mutex = new DatabaseSync(`${this.path}.lock.sqlite`);
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      const deadline = Date.now() + 5000;
      for (;;) {
        try { mutex.exec("BEGIN IMMEDIATE"); break; }
        catch (error) {
          if ((error as { errcode?: number }).errcode !== 5 || Date.now() >= deadline) throw error;
          await setTimeout(20);
        }
      }
      const entries = await this.read();
      // Only the lock owner can create index temporaries; leftovers belong to crashed writers.
      const prefix = basename(this.path) + ".";
      for (const name of await readdir(dirname(this.path))) {
        if (name.startsWith(prefix) && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/.test(name.slice(prefix.length))) {
          await rm(join(dirname(this.path), name), { force: true });
        }
      }
      const result = await change(entries);
      await writeFile(temporary, JSON.stringify(entries, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      await rename(temporary, this.path);
      return result;
    } finally {
      try { await rm(temporary, { force: true }); }
      finally { mutex.close(); }
    }
  }
}
