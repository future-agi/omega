import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import type { DurableRunRecord, DurableRunStore, ToolCall, ToolResult } from "@omega/core";
import { ownField } from "../own-fields.js";
import { liveChatSessionRef } from "./session-switch.js";

/** An explicit --workspace is the file tools' root, even when launched elsewhere. */
export function instructionFileCwd(workspaceRoot: string): string {
  const cwd = process.cwd();
  // Compare physical paths: a launch from the target of a symlinked workspace is inside it.
  const physical = (dir: string) => { try { return realpathSync(dir); } catch { return path.resolve(dir); } };
  const relative = path.relative(physical(workspaceRoot), physical(cwd));
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? workspaceRoot : cwd;
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}

/** Publish successful file touches only at an operator input boundary. */
export class InstructionFileEvents {
  private readonly sessions = new Map<string, Set<string>>();
  private activeSession?: string;
  touchedPaths: readonly string[] = [];

  private store?: DurableRunStore;
  private workspace?: string;
  private readonly records = new Map<string, string>();
  private readonly persisted = new Map<string, Set<string>>();
  private touchPrefix = "";

  restore(sessionId: string, record: DurableRunRecord, store: DurableRunStore, workspaceRoot: string): void {
    this.store = store;
    this.workspace = path.resolve(workspaceRoot);
    this.records.set(sessionId, record.id);
    this.touchPrefix = `instructionFileTouch:${createHash("sha256").update(this.workspace).digest("hex")}:`;
    const paths = new Set(Object.keys(record.metadata ?? {}).filter(key => key.startsWith(this.touchPrefix))
      .map(key => key.slice(this.touchPrefix.length)));
    this.sessions.set(sessionId, new Set(paths));
    this.persisted.set(sessionId, paths);
  }

  async record(sessionId: string, result: ToolResult, call: ToolCall): Promise<void> {
    if (!result.ok || field(result.metadata, "toolExecuted") === false || (call.name !== "file_read" && call.name !== "file_write")) return;
    const effectivePath = field(result.content, "path");
    if (field(result.content, "ok") === false || typeof effectivePath !== "string" || !effectivePath) return;
    const file = this.workspace ? path.relative(this.workspace, path.resolve(this.workspace, effectivePath)) : effectivePath;
    if (!file || file === ".." || file.startsWith(`..${path.sep}`) || path.isAbsolute(file)) return;
    let paths = this.sessions.get(sessionId);
    if (!paths) this.sessions.set(sessionId, paths = new Set());
    paths.add(file);
    const id = this.records.get(sessionId);
    const saved = this.persisted.get(sessionId);
    if (id && this.store && saved && !saved.has(file)) {
      try {
        // Metadata patches merge keys. Distinct touches never replace a concurrent client's set.
        await this.store.update(id, { metadata: { [this.touchPrefix + file]: true } });
        saved.add(file);
      } catch { /* Ephemeral sessions still retain touches in memory. */ }
    }
  }

  async beginTurn(sessionId: string): Promise<boolean> {
    if (!this.records.has(sessionId) && this.store && this.workspace) {
      const live = liveChatSessionRef(this.store);
      if (live?.sessionId === sessionId) {
        // A folder that cannot be written has no saved touches to read, and that must not end the turn.
        const record = await this.store.get(live.recordId).catch(() => undefined);
        if (record) {
          const before = this.sessions.get(sessionId) ?? [];
          this.restore(sessionId, record, this.store, this.workspace);
          for (const file of before) this.sessions.get(sessionId)?.add(file);
        }
      }
    }
    const paths = this.sessions.get(sessionId);
    const size = paths?.size ?? 0;
    const changed = this.activeSession === sessionId
      ? this.touchedPaths.length !== size
      : this.touchedPaths.length > 0 || size > 0;
    this.activeSession = sessionId;
    if (changed) this.touchedPaths = paths ? [...paths] : [];
    return changed;
  }
}
