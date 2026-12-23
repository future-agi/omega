import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { discoverStudioProject, type StudioDevStore } from "@omega/studio";
import { parseStudioProjectManifest } from "@omega/studio-protocol";

type ThreadTtlConfig = ReturnType<typeof parseStudioProjectManifest>["threads"];
export interface ThreadTtlTiming { readonly clock?: () => number; readonly tickMs?: number }
/** At most this many expired threads are sent to DELETE per sweep; the next sweep resumes after the last one tried. */
export const THREAD_TTL_SWEEP_LIMIT = 100;
/** studio_meta key: when langgraph.json checkpointer.ttl first took effect; its default applies only to threads created since. */
export const LANGGRAPH_TTL_SINCE_KEY = "langgraph_checkpointer_ttl_since";
// Configurations read from langgraph.json checkpointer.ttl (LangGraph's delete TTL is not retroactive).
const importedConfigs = new WeakSet<object>();

/** Read only the new block before auth's manifest loader can obscure its validation error. */
export function readThreadTtlConfig(projectPath: string): ThreadTtlConfig {
  let raw: unknown;
  try {
    const directory = statSync(projectPath).isDirectory();
    const root = realpathSync(directory ? projectPath : path.dirname(projectPath));
    const file = directory ? path.join(root, "omega.studio.json") : projectPath;
    // A folder without a manifest may still open its root langgraph.json (which never throws here).
    if (directory && !existsSync(file)) return importedLangGraphThreadTtl(projectPath);
    const real = realpathSync(file), relative = path.relative(root, real);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error();
    raw = JSON.parse(decodeProjectText(readFileSync(real)));
  } catch { throw new Error("Invalid project auth configuration"); }
  const threads = raw !== null && typeof raw === "object" && Object.hasOwn(raw, "threads")
    ? parseStudioProjectManifest({ entries: [], threads: (raw as Record<string, unknown>).threads }).threads : undefined;
  const imported = importedLangGraphThreadTtl(projectPath);
  if (imported === undefined) return threads;
  // A threads block without ttlMinutes turns cleanup off, so it sets no competing expiry.
  if (threads !== undefined && threads.ttlMinutes !== undefined) throw new Error("Thread expiry is set in both omega.studio.json threads and langgraph.json checkpointer.ttl; keep one.");
  return imported;
}

/** A Python langgraph.json's checkpointer.ttl, only when that imported config is the project that runs. */
function importedLangGraphThreadTtl(projectPath: string): ThreadTtlConfig {
  const root = statSync(projectPath).isDirectory() ? projectPath : path.dirname(projectPath);
  if (!existsSync(path.join(root, "langgraph.json"))) return undefined;
  let source;
  // Discovery problems are reported by the project load that follows. A declared checkpointer.ttl (or a langgraph.json
  // that cannot be parsed, which may declare one) refuses the start instead: a sweep left off keeps threads past expiry.
  try { source = discoverStudioProject(projectPath); } catch {
    if (mayDeclareCheckpointerTtl(path.join(root, "langgraph.json"))) {
      throw new Error("langgraph.json sets checkpointer.ttl, but the project could not be read, so thread expiry cannot apply");
    }
    return undefined;
  }
  if (source.langgraphThreadTtl === undefined) return undefined;
  const config = { ttlMinutes: source.langgraphThreadTtl.ttlMinutes, sweepMinutes: source.langgraphThreadTtl.sweepMinutes };
  importedConfigs.add(config);
  return config;
}

/** Whether langgraph.json sets checkpointer.ttl, read with own-property checks only; an unreadable file may, so it counts. */
function mayDeclareCheckpointerTtl(file: string): boolean {
  let raw: unknown;
  try { raw = JSON.parse(decodeProjectText(readFileSync(file))); } catch { return true; }
  if (raw === null || typeof raw !== "object" || !Object.hasOwn(raw, "checkpointer")) return false;
  const checkpointer = (raw as Record<string, unknown>).checkpointer;
  if (checkpointer === null || typeof checkpointer !== "object" || !Object.hasOwn(checkpointer, "ttl")) return false;
  const ttl = (checkpointer as Record<string, unknown>).ttl;
  return ttl !== null && ttl !== undefined;
}

/**
 * The persisted time checkpointer.ttl took effect, set on the first serve start with it and kept across restarts.
 * A start without it clears the time, so re-enabling never reaches threads created while it was off.
 */
function langGraphTtlSince(devStore: StudioDevStore, enabled: boolean, clock: () => number): number | undefined {
  const db = devStore.sqlite;
  if (!enabled) { db.prepare("DELETE FROM studio_meta WHERE key = ?").run(LANGGRAPH_TTL_SINCE_KEY); return undefined; }
  db.prepare("INSERT OR IGNORE INTO studio_meta (key, value) VALUES (?, ?)").run(LANGGRAPH_TTL_SINCE_KEY, new Date(clock()).toISOString());
  const row = db.prepare("SELECT value FROM studio_meta WHERE key = ?").get(LANGGRAPH_TTL_SINCE_KEY);
  const since = typeof row?.value === "string" ? Date.parse(row.value) : Number.NaN;
  // An unreadable time spares every thread rather than deleting ones that may predate the setting.
  return Number.isFinite(since) ? since : Number.POSITIVE_INFINITY;
}

/** Uses the existing terminal-only DELETE route: admission, current run checks and full cascade. */
export function serveThreadTtl(options: {
  readonly devStore: StudioDevStore;
  readonly config: ThreadTtlConfig;
  readonly upstream: { readonly port: number; readonly token: string };
  readonly timing?: ThreadTtlTiming;
}): { stop(): Promise<void> } {
  const { devStore, config, upstream, timing } = Object.assign(Object.create(null), options) as typeof options;
  const ttl = config !== undefined && Object.hasOwn(config, "ttlMinutes") ? config.ttlMinutes : undefined;
  const clock = timing !== undefined && Object.hasOwn(timing, "clock") ? timing.clock ?? Date.now : Date.now;
  const configuredInterval = (config !== undefined && Object.hasOwn(config, "sweepMinutes") ? config.sweepMinutes : 5) * 60_000;
  const interval = timing !== undefined && Object.hasOwn(timing, "tickMs") ? timing.tickMs ?? configuredInterval : configuredInterval;
  const since = langGraphTtlSince(devStore, config !== undefined && importedConfigs.has(config), clock);
  let stopped = false, timer: ReturnType<typeof setTimeout> | undefined;
  let pending = Promise.resolve();
  // Process-local resume point (list order is created_at, id); a restart simply starts from the oldest thread again.
  let cursor: readonly [string, string] | undefined;
  const sweep = async () => {
    const all = await devStore.records.threads.list();
    const after = cursor === undefined ? 0 : all.findIndex(row => row.createdAt > cursor![0] || (row.createdAt === cursor![0] && row.id > cursor![1]));
    const ordered = after <= 0 ? all : [...all.slice(after), ...all.slice(0, after)];
    let attempts = 0;
    for (const candidate of ordered) {
      if (stopped || attempts >= THREAD_TTL_SWEEP_LIMIT) break;
      // Raw age only selects candidates; DELETE atomically checks the API's effective activity, including the latest run.
      const thread = await devStore.records.threads.get(candidate.id);
      if (thread === undefined) continue;
      const own = Object.hasOwn(thread, "ttl") ? thread.ttl?.ttlMinutes : undefined;
      const minutes = own ?? ttl;
      if (minutes === undefined) continue;
      // checkpointer.ttl's default leaves threads created before it took effect; a per-thread ttl still applies.
      if (own === undefined && since !== undefined && !(Date.parse(thread.createdAt) >= since)) continue;
      const cutoff = clock() - minutes * 60_000;
      if (!(Date.parse(thread.updatedAt) < cutoff)) continue;
      attempts++;
      cursor = [thread.createdAt, thread.id];
      const response = await fetch(`http://127.0.0.1:${upstream.port}/studio/v1/threads/${encodeURIComponent(thread.id)}`, {
        method: "DELETE", headers: { authorization: `Bearer ${upstream.token}`, "x-omega-actor": "thread-ttl", "x-omega-cron-cleanup": "terminal",
          "x-omega-expire-before": new Date(cutoff).toISOString() },
        signal: AbortSignal.timeout(10_000)
      });
      await response.text();
      // A missing thread or a newly unsettled run is normal; retry busy threads in a later sweep.
      if (!response.ok && response.status !== 404 && response.status !== 409) throw new Error(`Thread TTL deletion failed (HTTP ${response.status})`);
    }
  };
  const schedule = (remaining = interval): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      // Long intervals are chunked rather than overflowing Node's timer into a tight loop.
      if (remaining > 2_147_483_647) { schedule(remaining - 2_147_483_647); return; }
      pending = sweep().catch(error => {
        process.stderr.write(`omega serve: thread TTL sweep failed: ${error instanceof Error ? error.message : String(error)}\n`);
      }).finally(() => schedule());
    }, Math.min(remaining, 2_147_483_647));
    timer.unref();
  };
  schedule();
  return { stop: async () => { stopped = true; clearTimeout(timer); await pending; } };
}

// Imported last (imports are hoisted) so the cited line numbers above are unchanged.
import { decodeProjectText } from "../project-text.js";
