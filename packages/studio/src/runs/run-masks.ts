// How a server on a run store URL masks runs other servers executed. Stored events are raw, and each server masks with the values
// it knows. With the deployment's mask key every server shares one encrypted mask set (postgres-secret-masks.ts): this server
// writes the values it learns, and reloads the whole set before it sends stored run content (a reply body or frame, a follower's
// batch). Each run records the mask scope of the servers that executed it (studio_runs.mask_scope): a run executed under another
// scope (a server without the key, or with another key) is refused here, since this server cannot know its values.
//
// Without a run store URL nothing here applies: one server executes and serves every run of its file.

import { randomBytes } from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { StudioProtocolError } from "@omega/studio-protocol";
import type { StudioSecretValues } from "../http/redaction.js";
import type { StudioSharedMasks } from "./postgres-secret-masks.js";

/** The refusal a server without the mask key gives for a run other servers executed (the sentence is fixed). */
export const KEYLESS_RUN_REFUSAL = "This server has no mask key, so it can't show runs other servers executed. Set OMEGA_RUN_STORE_MASK_KEY on every server that shares this run store.";
/** The refusal for a run executed by servers holding another mask key. */
export const OTHER_KEY_RUN_REFUSAL = "This run was executed by servers with another mask key, so this server can't show it. Give every server that shares this run store the same OMEGA_RUN_STORE_MASK_KEY.";

/** The refusal a server with the key gives for a run stored before its servers shared a mask set, executed by another server. */
export const UNSCOPED_RUN_REFUSAL = "This run was executed before this deployment's servers shared a mask set, so only the server that executed it can show it.";

/** Whether `error` is one of these refusals: this server may not show the run. A mask set that could not be loaded is not. */
export const isRunMaskRefusal = (error: unknown): error is StudioProtocolError =>
  error instanceof StudioProtocolError && [KEYLESS_RUN_REFUSAL, OTHER_KEY_RUN_REFUSAL, UNSCOPED_RUN_REFUSAL].includes(error.message);

/** The run index operations this uses (the Postgres run index has them; postgres-run-index.ts). */
interface MaskScopedIndex {
  setMaskScope?(scope: string, executed?: (id: string) => void): void;
  maskInfoOf?(id: string): Promise<{ readonly scope: string | null; readonly ownerServer: string | null; readonly ownerRuntime: string | null } | undefined>;
}

/** The runs this process started or claimed, newest kept: who may serve a run that has no recorded scope. */
const EXECUTED_KEPT = 100_000;

/** A server's masking of runs on a run store URL. */
export interface StudioRunMasks {
  /** True when this server shares its deployment's mask set (it has the key). */
  readonly shared: boolean;
  /** Resolves once a mask reload that started after this call has finished; rejects (value-free) when it failed. */
  fresh(): Promise<void>;
  /**
   * Throws the refusal for a run executed under another mask scope. A run with no recorded scope (stored before scopes were
   * written) passes only on the server that executes or executed it: this process, its row's current owner, its recorded managed
   * runtime, or (without the key) the server whose local file started it; every other server refuses it. A run that is not stored
   * passes (the caller answers not found).
   */
  checkRun(runId: string, executingHere: boolean): Promise<void>;
  /** This deployment's rows that did not decrypt at the last reload (a count; their content is never read or named). */
  undecryptable(): number;
  close(): void;
}

/** The mask scope of a server without the key: random, kept beside its local file, so it stays the same across its restarts. */
export function localMaskScope(location: string): string {
  // A store with no file of its own (in memory, or a relative name): this process's own scope, kept nowhere.
  if (location === ":memory:" || !path.isAbsolute(location)) return `local:${randomBytes(16).toString("hex")}`;
  const file = `${location}.mask-scope`;
  try {
    const kept = readFileSync(file, "utf8").trim();
    if (/^local:[0-9a-f]{32}$/.test(kept)) return kept;
  } catch { /* none yet */ }
  const scope = `local:${randomBytes(16).toString("hex")}`;
  writeFileSync(file, `${scope}\n`, { mode: 0o600, flag: "w" });
  try { chmodSync(file, 0o600); } catch { /* best effort on a file system without modes */ }
  return scope;
}

/**
 * Sets up a URL server's run masking: writes this server's scope on every run it executes, and with `shared` stores what
 * `secrets` gains (except `sessionOnly` values) and reloads the set on demand. The initial reload is awaited: a set that
 * cannot be read fails the start.
 */
export async function startStudioRunMasks(options: {
  readonly index: unknown;
  readonly secrets: StudioSecretValues;
  readonly location: string;
  readonly shared?: StudioSharedMasks;
  /** This server's id (a run's owner_server while it executes here) and its managed runtime's key, when it has one. */
  readonly serverId?: string;
  readonly runtimeKey?: string | null;
  /**
   * Without the key only: whether this server's local file holds the run's policy copy (written by the run start this server
   * accepted, in every release with a run store URL). It shows a run with no recorded scope, an earlier release's, to the server
   * whose file started it, across restarts. A server with the key never uses it: a revision on a shared /data file did not run
   * what an earlier revision ran.
   */
  readonly heldLocally?: (runId: string) => boolean;
  /** Values this server holds that never go to the shared set (model keys given in a session). */
  readonly sessionOnly?: ReadonlySet<string>;
  readonly warn?: (message: string) => void;
}): Promise<StudioRunMasks> {
  const index = options.index as MaskScopedIndex;
  const shared = options.shared;
  const scope = shared?.maskScope() ?? localMaskScope(options.location);
  const executed = new Set<string>();
  index.setMaskScope?.(scope, (id) => {
    executed.delete(id);
    executed.add(id);
    if (executed.size > EXECUTED_KEPT) executed.delete(executed.values().next().value!);
  });
  const warn = options.warn ?? ((message: string) => { console.warn(message); });
  let stop = (): void => undefined;
  let undecryptable = 0;
  if (shared !== undefined) {
    const keep = (values: readonly string[]) => values.filter((value) => options.sessionOnly?.has(value) !== true);
    const exact = new Set(options.secrets.exactValues());
    shared.persist(keep(options.secrets.values().filter((value) => !exact.has(value))), keep([...exact]));
    stop = options.secrets.onAdded((values, exactValues) => { shared.persist(keep(values), keep(exactValues)); });
  }
  const reload = async (): Promise<void> => {
    if (shared === undefined) return;
    const loaded = await shared.load();
    options.secrets.add(loaded.values, loaded.exactValues);
    if (loaded.undecryptable > undecryptable) warn(`Studio skipped ${String(loaded.undecryptable)} shared secret masks this server's key cannot open.`);
    undecryptable = loaded.undecryptable;
  };
  // A reload that started before a caller asked does not count for it: the caller waits for the next one. One reload in flight
  // serves every caller that asked before it started.
  let running: Promise<void> | undefined;
  let queued: Promise<void> | undefined;
  const start = (): Promise<void> => {
    const current = reload().finally(() => { if (running === current) running = undefined; });
    running = current;
    return current;
  };
  const fresh = (): Promise<void> => {
    if (shared === undefined) return Promise.resolve();
    if (queued !== undefined) return queued;
    if (running === undefined) return start();
    const next = running.then(() => undefined, () => undefined).then(() => { if (queued === next) queued = undefined; return start(); });
    queued = next;
    return next;
  };
  await fresh();
  return {
    shared: shared !== undefined,
    fresh: () => fresh().catch(() => {
      throw new StudioProtocolError("storage_unavailable", "Studio could not load this deployment's secret masks, so it sent nothing.", 503);
    }),
    async checkRun(runId, executingHere) {
      if (executingHere || index.maskInfoOf === undefined) return;
      const info = await index.maskInfoOf(runId);
      if (info === undefined || info.scope === scope) return;
      if (info.scope === null) {
        // Fail closed: a run no scope was written for is this server's only when it can show it executed it.
        if (executed.has(runId)) return;
        if (options.serverId !== undefined && info.ownerServer === options.serverId) return;
        if (options.runtimeKey !== undefined && options.runtimeKey !== null && info.ownerRuntime === options.runtimeKey) return;
        if (shared === undefined && options.heldLocally?.(runId) === true) return;
      }
      const sentence = shared === undefined ? KEYLESS_RUN_REFUSAL : info.scope === null ? UNSCOPED_RUN_REFUSAL : OTHER_KEY_RUN_REFUSAL;
      throw new StudioProtocolError("storage_unavailable", sentence, 409, { runId });
    },
    undecryptable: () => undecryptable,
    close: () => { stop(); }
  };
}

/** What a route check reads: the server's masks, its live runs, and the run store's interrupt rows and thread links. */
interface MaskedRouteState {
  readonly masks?: StudioRunMasks;
  readonly reads: { readonly registry: { readonly active: { has(id: string): boolean } } };
  readonly devStore: {
    readonly records: {
      readonly interrupts?: { get(id: string): Promise<{ readonly runId: string } | undefined> };
      readonly threads: { runsOf(threadId: string): Promise<readonly string[]> | readonly string[] };
    };
  };
}

const segment = (value: string | undefined): string | undefined => {
  if (value === undefined || value === "") return undefined;
  try { return decodeURIComponent(value); } catch { return undefined; }
};

/**
 * Before a route runs on a run store URL: a route on a run (`{runId}`, any method but DELETE, which answers no run content), on an
 * interrupt (`{interruptId}`: its stored row's run, or the run its id was built from), or a read of a thread (`GET {threadId}`
 * routes but the thread's own record: each run linked to it) refuses a run executed under another mask scope (checkRun). The
 * interrupt list and stream check each row they send (interrupts/routes.ts).
 */
export async function checkMaskedRoute(state: MaskedRouteState, method: string, operationId: string | undefined, params: Readonly<Record<string, string | undefined>>): Promise<void> {
  const masks = state.masks;
  if (masks === undefined) return;
  const check = (runId: string) => masks.checkRun(runId, state.reads.registry.active.has(runId));
  const runId = segment(Object.hasOwn(params, "runId") ? params.runId : undefined);
  if (runId !== undefined && method !== "DELETE") await check(runId);
  const interruptId = segment(Object.hasOwn(params, "interruptId") ? params.interruptId : undefined);
  if (interruptId !== undefined && operationId !== "getApproval" && operationId !== "decideApproval") { // approvals/routes.ts: a masked id is approval_not_found
    const row = await state.devStore.records.interrupts?.get(interruptId);
    const separator = interruptId.indexOf(":");
    const owner = row !== undefined ? row.runId : separator > 0 ? interruptId.slice(0, separator) : undefined;
    if (owner !== undefined && owner !== "") await check(owner);
  }
  const threadId = segment(Object.hasOwn(params, "threadId") ? params.threadId : undefined);
  if (threadId !== undefined && method === "GET" && operationId !== "getThread") {
    for (const linked of await state.devStore.records.threads.runsOf(threadId)) await check(linked);
  }
}
