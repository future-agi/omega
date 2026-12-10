import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import type { McpFormQuestion } from "./mcp-form-questions.js";
import type { McpRoundQuestion } from "./mcp-rounds.js";
import { isRelayQuestion, relayKeyValid, relayQuestionKey } from "./mcp-relay.js";

export interface McpContinuationBinding {
  /** Server-derived authenticated identity (including tenant scope), never client context or a bearer. */
  readonly caller: string;
  readonly tool: string;
  readonly arguments: unknown;
  readonly context: unknown;
  readonly runId: string;
  readonly checkpointId: string;
  /** Exact approval identity presented by Studio for a checkpoint review. */
  readonly approvalBinding?: string;
  /** Fingerprint of a legacy approval's identity and reviewed input. */
  readonly legacyApprovalDigest?: string;
  /** Original typed wait question, snapshotted for validation and replay; absent for legacy approvals. */
  readonly form?: McpFormQuestion;
  /** Ordered, server-derived round snapshot; checkpointId is its content-key hash. */
  readonly questions?: readonly McpRoundQuestion[];
}
// Only return this from resume when the first upstream write was explicitly refused before taking effect.
export const MCP_ROUND_NOT_APPLIED = Symbol("MCP round not applied");
type Outcome = { ok: true; value: unknown; nextNonce?: string } | { ok: false };
type Claim = { answers: string; pending: boolean; outcome: Promise<Outcome>; saved?: Outcome };
type Entry = { nonce: string; key: string; scope: string; binding: McpContinuationBinding; expires: number; claim?: Claim; unavailable?: boolean };
const invalid = () => new Error("Invalid MCP continuation");
const own = (value: unknown, key: string): unknown => value !== null && typeof value === "object" && Object.hasOwn(value, key)
  ? (value as Record<string, unknown>)[key] : undefined;
const PAUSED_TTL = 86_400_000, COMPLETED_TTL = 600_000;
export function mcpContinuationTtls(seconds: string | undefined) {
  if (seconds !== undefined && (!/^[1-9][0-9]*$/.test(seconds) || Number(seconds) < 60 || Number(seconds) > 86400)) throw invalid();
  const cap = seconds === undefined ? PAUSED_TTL : Number(seconds) * 1000;
  return { pausedTtlMs: Math.min(PAUSED_TTL, cap), completedTtlMs: Math.min(COMPLETED_TTL, cap) };
}

// Strict JSON, including prototype-named data; bound traversal and total UTF-8 serialization.
function stable(input: unknown): string {
  let nodes = 0, bytes = 0;
  const add = (text: string) => { bytes += Buffer.byteLength(text); if (bytes > 65_536) throw invalid(); return text; };
  const visit = (value: unknown, depth: number): string => {
    if (++nodes > 4096 || depth > 32) throw invalid();
    if (typeof value === "string") { if (value.length > 65_536) throw invalid(); return add(JSON.stringify(value)); }
    if (value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return add(JSON.stringify(value));
    if (typeof value !== "object" || value === null) throw invalid();
    const array = Array.isArray(value), proto = Object.getPrototypeOf(value);
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) throw invalid();
    const own = Reflect.ownKeys(value), length = array ? (value as unknown[]).length : 0;
    if (own.length > 4097 || own.some((key) => typeof key !== "string") || (array && (length > 4096 || own.length !== length + 1))) throw invalid();
    const keys = array ? Array.from({ length }, (_, i) => String(i)) : (own as string[]).sort();
    const open = add(array ? "[" : "{");
    const parts = keys.map((key, i) => {
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (!property?.enumerable || !Object.hasOwn(property, "value")) throw invalid();
      return (i ? add(",") : "") + (array ? "" : visit(key, depth + 1) + add(":")) + visit(property.value, depth + 1);
    });
    return open + parts.join("") + add(array ? "]" : "}");
  };
  return visit(input, 0);
}
const snapshot = (text: string): unknown => JSON.parse(text, (_key, value: unknown) =>
  value !== null && typeof value === "object" ? Object.freeze(value) : value);
function bound(input: McpContinuationBinding) {
  const key = stable(input), value = snapshot(key) as Record<string, unknown>;
  if (!value || Array.isArray(value) || Object.keys(value).filter((name) => !["form", "questions", "approvalBinding", "legacyApprovalDigest"].includes(name)).sort().join(",") !== "arguments,caller,checkpointId,context,runId,tool" ||
    !["caller", "tool", "runId", "checkpointId"].every((name) => Object.hasOwn(value, name) && typeof value[name] === "string" && value[name].trim().length > 0)) throw invalid();
  if (Object.hasOwn(value, "approvalBinding") && (Object.hasOwn(value, "questions") || Object.hasOwn(value, "form") ||
    typeof value.approvalBinding !== "string" || !/^approval:v1:[a-f0-9]{64}$/u.test(value.approvalBinding))) throw invalid();
  if (Object.hasOwn(value, "legacyApprovalDigest") && (Object.hasOwn(value, "approvalBinding") || Object.hasOwn(value, "questions") ||
    Object.hasOwn(value, "form") || typeof value.legacyApprovalDigest !== "string" || !/^[a-f0-9]{64}$/u.test(value.legacyApprovalDigest))) throw invalid();
  const checkForm = (form: McpFormQuestion) => {
    if (!form || Object.keys(form).filter((name) => !["toolSchema", "checkpointId"].includes(name)).sort().join(",") !== "interruptId,message,nodeId,requestedSchema,scalar" ||
      ![form.interruptId, form.message].every((item) => typeof item === "string" && item.trim()) || typeof form.nodeId !== "string" ||
      (!form.nodeId.trim() && !Object.hasOwn(form, "toolSchema")) || typeof form.scalar !== "boolean" ||
      !form.requestedSchema || Array.isArray(form.requestedSchema) || typeof form.requestedSchema !== "object" || own(form.requestedSchema, "type") !== "object") throw invalid();
    if (Object.hasOwn(form, "checkpointId") && (typeof form.checkpointId !== "string" || !form.checkpointId.trim())) throw invalid();
    if (Object.hasOwn(form, "toolSchema") && (form.scalar !== false ||
      (form.toolSchema !== null && (!form.toolSchema || Array.isArray(form.toolSchema) || typeof form.toolSchema !== "object")))) throw invalid();
  };
  if (Object.hasOwn(value, "form")) checkForm(value.form as McpFormQuestion);
  if (Object.hasOwn(value, "questions")) {
    if (Object.hasOwn(value, "form") || !Array.isArray(value.questions) || value.questions.length < 1 || value.questions.length > 20) throw invalid();
    let previous = "";
    const ids = new Map<string, boolean>();
    for (const question of value.questions as McpRoundQuestion[]) {
      if (!question || Object.keys(question).filter((name) => name !== "relayKey").sort().join(",") !== "form,interruptIds,key" ||
        typeof question.key !== "string" || question.key <= previous || !Array.isArray(question.interruptIds) || !question.interruptIds.length) throw invalid();
      checkForm(question.form);
      const relay = isRelayQuestion(question), tool = Object.hasOwn(question.form, "toolSchema");
      if (relay) {
        if (typeof question.relayKey !== "string" || !relayKeyValid(question.relayKey) || tool || question.form.scalar ||
          question.interruptIds.length !== 1 || (question.key !== question.relayKey &&
            question.key !== relayQuestionKey(question.form.interruptId, question.relayKey))) throw invalid();
      } else if (!/^(question|review)-[a-f0-9]{16}$/.test(question.key) || tool !== question.key.startsWith("review-") ||
        (tool && question.interruptIds.length !== 1)) throw invalid();
      if (question.form.interruptId !== question.interruptIds[0]) throw invalid();
      let lastId = "";
      for (const id of question.interruptIds) {
        if (typeof id !== "string" || !id.trim() || id <= lastId || (ids.has(id) && (!relay || !ids.get(id)))) throw invalid();
        ids.set(id, relay); lastId = id;
      }
      previous = question.key;
    }
  }
  return { key, binding: value as unknown as McpContinuationBinding };
}

/**
 * One live owner per path: a sidecar `<path>.owner` SQLite database held in an open EXCLUSIVE transaction for the
 * store's lifetime. It is an OS advisory lock: the kernel releases it when the process exits or crashes, so no stale
 * marker survives (a restarted container whose server is pid 1 again starts cleanly), it holds across processes and
 * PID namespaces sharing the volume, and SQLite refuses a second connection in the same process. Claims are also
 * atomic in the main database, as a second guard.
 */
function takeLock(file: string): Sqlite {
  const sqlite = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (path: string, options?: { timeout?: number }) => Sqlite };
  const lock = new sqlite.DatabaseSync(file, { timeout: 0 });
  try { lock.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;"); }
  catch { lock.close(); throw new Error("The MCP continuation store at this path is in use by another live server"); }
  return lock;
}
function releaseLock(lock: Sqlite): void { try { lock.close(); } catch { /* already closed */ } }
type Sqlite = { exec(sql: string): void; close(): void; prepare(sql: string): {
  run(...args: (string | number | null)[]): unknown; all(): Record<string, unknown>[];
} };
function privateFile(file: string, create: boolean) {
  if (create) {
    try { closeSync(openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)); return; }
    catch (error) { if (own(error, "code") !== "EEXIST") throw error; }
  }
  let info;
  try { info = lstatSync(file); } catch (error) { if (!create && own(error, "code") === "ENOENT") return; throw error; }
  if (!info.isFile() || (process.getuid !== undefined && info.uid !== process.getuid())) throw invalid();
  if ((info.mode & 0o777) !== 0o600) chmodSync(file, 0o600);
}

/** Bounded snapshots and one live owner per path. close() invalidates this instance, not durable rows.
 * A persisted uncertain claim is never resumed after restart; expiry is NOT permission to retry writes.
 */
export function createMcpContinuationStore(options: {
  capacity: number; pausedTtlMs?: number; completedTtlMs?: number; path?: string; key?: Uint8Array; now?: () => number;
  /** Earlier revisions' store paths (managed revisions), read only to tell a redeploy-expired token from an unknown one. */
  predecessors?: readonly string[];
  /** Compatibility cap for existing callers; new deployment configuration uses the two lifetimes. */
  ttlMs?: number;
}) {
  const { capacity, ttlMs, path, now = path === undefined ? () => performance.now() : () => Date.now() } = options;
  const pausedTtlMs = Math.min(options.pausedTtlMs ?? PAUSED_TTL, ttlMs ?? PAUSED_TTL);
  const completedTtlMs = Math.min(options.completedTtlMs ?? COMPLETED_TTL, ttlMs ?? COMPLETED_TTL);
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 1024 || typeof now !== "function" ||
    (ttlMs !== undefined && (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 3_600_000)) ||
    ![pausedTtlMs, completedTtlMs].every((ttl) => Number.isSafeInteger(ttl) && ttl >= 1 && ttl <= PAUSED_TTL) ||
    (path !== undefined && (typeof path !== "string" || !path.trim() || options.key === undefined)) ||
    (options.key !== undefined && (!(options.key instanceof Uint8Array) || options.key.byteLength !== 32))) throw invalid();
  const predecessors = options.predecessors === undefined ? [] : [...options.predecessors];
  if (predecessors.length > 64 || predecessors.some((file) => typeof file !== "string" || !file.trim())) throw invalid();
  const secret = Buffer.from(options.key ?? randomBytes(32));
  const hash = (token: string) => createHmac("sha256", secret).update(token).digest("hex");
  // Regenerate identical reissuances from a non-capability nonce; retain only keyed token hashes.
  const issue = (nonce: string) => createHmac("sha256", secret).update(`mint:${nonce}`).digest("base64url");
  const entries = new Map<string, Entry>();
  let db: Sqlite | undefined, closed = false, last = 0, lock: Sqlite | undefined;
  const write = (id: string, entry: Entry) => db?.prepare("INSERT OR REPLACE INTO mcp_continuations (hash, nonce, binding, expires, state, answers, outcome) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(id, entry.nonce, entry.key, entry.expires, entry.claim ? entry.claim.saved ? "settled" : "uncertain" : "paused",
      entry.claim?.answers ?? null, entry.claim?.saved ? JSON.stringify(entry.claim.saved) : null);
  const prune = () => {
    if (closed) throw invalid();
    const time = now();
    if (!Number.isFinite(time) || time < 0 || time > Number.MAX_SAFE_INTEGER - Math.max(pausedTtlMs, completedTtlMs)) throw invalid();
    last = Math.max(last, time);
    for (const [id, entry] of entries) if (entry.expires <= last && !entry.claim?.pending) {
      db?.prepare("DELETE FROM mcp_continuations WHERE hash = ?").run(id); entries.delete(id);
    }
    return last;
  };
  if (path !== undefined) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    privateFile(path, true);
    for (const suffix of ["-journal", "-wal", "-shm"]) privateFile(`${path}${suffix}`, false);
    // One live owner per path: overlapping stores would each cache the same row and both claim it, bypassing the
    // replay latch. A pid lock file is taken before the database is read; a stale lock (its process is gone) is cleared.
    privateFile(`${path}.owner`, true);
    lock = takeLock(`${path}.owner`);
    const sqlite = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (path: string) => Sqlite };
    try { db = new sqlite.DatabaseSync(path); } catch (error) { if (lock) releaseLock(lock); throw error; }
    try {
      db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
      db.exec("CREATE TABLE IF NOT EXISTS mcp_continuations (hash TEXT PRIMARY KEY, nonce TEXT NOT NULL, binding TEXT NOT NULL, expires REAL NOT NULL, state TEXT NOT NULL, answers TEXT, outcome TEXT)");
      const time = prune();
      for (const row of db.prepare("SELECT rowid, * FROM mcp_continuations ORDER BY expires").all()) {
        let entry: Entry, id: string;
        try {
          const digest = own(row, "hash"), nonce = own(row, "nonce"), text = own(row, "binding"), expires = own(row, "expires");
          const state = own(row, "state"), answers = own(row, "answers"), data = own(row, "outcome");
          if (typeof digest !== "string" || typeof nonce !== "string" || !/^[a-f0-9]{64}$/.test(nonce) || digest !== hash(issue(nonce)) ||
            typeof text !== "string" || Buffer.byteLength(text) > 65_536 || typeof expires !== "number" || !Number.isFinite(expires) || expires <= time ||
            expires > Number.MAX_SAFE_INTEGER || !["paused", "uncertain", "settled"].includes(String(state))) throw invalid();
          const saved = bound(snapshot(text) as McpContinuationBinding), binding = saved.binding;
          if (saved.key !== text) throw invalid();
          entry = { ...saved, nonce, expires, scope: stable([binding.caller, binding.tool, binding.arguments, binding.context]) }; id = digest;
          if (state === "paused") { if (answers !== null || data !== null) throw invalid(); }
          else {
            if (typeof answers !== "string" || Buffer.byteLength(answers) > 65_536 || stable(snapshot(answers)) !== answers) throw invalid();
            let outcome: Outcome = { ok: false };
            if (state === "settled") {
              if (typeof data !== "string" || Buffer.byteLength(data) > 66_000) throw invalid();
              const result = snapshot(data), ok = own(result, "ok"), value = own(result, "value"), nextNonce = own(result, "nextNonce");
              const keys = result && typeof result === "object" ? Object.keys(result).sort().join(",") : "";
              if (ok === false && keys === "ok") outcome = { ok: false };
              else if (ok === true && (keys === "ok,value" || keys === "nextNonce,ok,value")) {
                stable(value);
                if (nextNonce !== undefined && (typeof nextNonce !== "string" || !/^[a-f0-9]{64}$/.test(nextNonce) ||
                  own(value, "resultType") !== "input_required" || own(value, "requestState") !== undefined)) throw invalid();
                outcome = { ok: true, value, ...(typeof nextNonce === "string" ? { nextNonce } : {}) };
              } else throw invalid();
            } else if (data !== null) throw invalid();
            entry.claim = { answers, pending: false, outcome: Promise.resolve(outcome), saved: outcome };
            if (state === "uncertain") entry.unavailable = true;
          }
        } catch { db.prepare("DELETE FROM mcp_continuations WHERE rowid = ?").run(own(row, "rowid") as number); continue; }
        entries.set(id, entry);
        if (entries.size > capacity) throw invalid(); // Never evict a live round to fit a smaller reopened store.
      }
    } catch (error) { db.close(); if (lock) releaseLock(lock); throw error; }
  }
  return {
    mint(input: McpContinuationBinding): string {
      const time = prune(), { key, binding } = bound(input);
      const scope = stable([binding.caller, binding.tool, binding.arguments, binding.context]);
      for (const entry of entries.values()) {
        if (entry.binding.runId !== binding.runId) continue;
        if (entry.scope !== scope) throw invalid();
        if (entry.binding.checkpointId === binding.checkpointId) {
          // Several successive tool calls can belong to the same still-running workflow checkpoint.
          if (entry.binding.form?.toolSchema !== undefined && binding.form?.toolSchema !== undefined &&
            entry.binding.form.interruptId !== binding.form.interruptId) continue;
          // A later occurrence can ask the same content, but must have entirely new interrupt identities.
          if (entry.claim && entry.binding.questions && binding.questions) {
            const next = new Set(binding.questions.flatMap((question) => question.interruptIds));
            if (entry.binding.questions.every((question) => question.interruptIds.every((id) => !next.has(id)))) continue;
          }
          if (entry.unavailable || entry.key !== key || entry.expires <= time) throw invalid();
          return issue(entry.nonce); // Reissuance cannot refresh TTL or bypass an existing claim.
        }
      }
      if (entries.size >= capacity) throw invalid();
      const nonce = randomBytes(32).toString("hex"), token = issue(nonce), id = hash(token);
      if (entries.has(id)) throw invalid();
      const entry = { nonce, key, scope, binding, expires: time + pausedTtlMs };
      write(id, entry); entries.set(id, entry);
      return token;
    },
    resolve(token: string, input: Omit<McpContinuationBinding, "runId" | "checkpointId" | "form" | "questions" | "approvalBinding" | "legacyApprovalDigest">): McpContinuationBinding {
      try {
        const time = prune(), scope = snapshot(stable(input)) as typeof input;
        if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token) || !scope ||
          Object.keys(scope).sort().join(",") !== "arguments,caller,context,tool") throw invalid();
        const entry = entries.get(hash(token));
        if (!entry || entry.unavailable || entry.expires <= time || entry.scope !== stable([scope.caller, scope.tool, scope.arguments, scope.context])) throw invalid();
        return entry.binding;
      } catch { throw invalid(); }
    },
    async attempt(token: string, input: McpContinuationBinding, answers: unknown,
      // Required on EVERY admitted attempt: authorize Studio access; for execute, verify its current waiting checkpoint.
      // Replay still needs current access authorization but must not require the consumed checkpoint to remain waiting.
      authorizeAndRevalidate: (binding: McpContinuationBinding, phase: "execute" | "replay") => boolean | Promise<boolean>,
      resume: (binding: McpContinuationBinding, answers: unknown) => unknown | Promise<unknown>,
    ): Promise<unknown> {
      try {
        const time = prune();
        if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw invalid();
        const id = hash(token), entry = entries.get(id);
        if (!entry || entry.unavailable || entry.expires <= time || entry.key !== bound(input).key ||
          typeof authorizeAndRevalidate !== "function" || typeof resume !== "function") throw invalid();
        const text = stable(answers);
        const live = () => { const time = prune(); if (entries.get(id) !== entry || entry.expires <= time) throw invalid(); return time; };
        let claim = entry.claim;
        if (claim) {
          if (claim.answers !== text) throw invalid();
          if (await authorizeAndRevalidate(entry.binding, "replay") !== true) throw invalid();
          live();
        } else {
          claim = { answers: text, pending: true, outcome: Promise.resolve({ ok: false }) };
          entry.claim = claim; // Synchronous reservation before callbacks; ambiguous failures keep the claim.
          // The durable reservation is atomic: only a still-paused row is claimed, so a second store on the same path
          // (the pid lock is advisory) can never run the same answers again; it loses here and answers invalid state.
          let won = true;
          try {
            if (db) won = Number(own(db.prepare("UPDATE mcp_continuations SET state = 'uncertain', answers = ? WHERE hash = ? AND state = 'paused'")
              .run(text, id), "changes")) === 1;
          } catch { claim.pending = false; throw invalid(); }
          if (!won) { claim.pending = false; entry.unavailable = true; throw invalid(); }
          const reserved = claim;
          reserved.outcome = Promise.resolve().then(async () => {
            live();
            if (await authorizeAndRevalidate(entry.binding, "execute") !== true) throw invalid();
            live();
            const result = await resume(entry.binding, snapshot(text));
            return result === MCP_ROUND_NOT_APPLIED ? result : snapshot(stable(result));
          }).then((value): Outcome => {
            const completedAt = live();
            if (value === MCP_ROUND_NOT_APPLIED) {
              // Restore the original paused row and deadline before making the claim available in memory.
              let released = db === undefined;
              try {
                if (db) released = Number(own(db.prepare("UPDATE mcp_continuations SET state = 'paused', answers = NULL WHERE hash = ? AND state = 'uncertain' AND answers = ?")
                  .run(id, text), "changes")) === 1;
              } catch { /* Keep the durable claim if we cannot prove the reset. */ }
              reserved.pending = false;
              if (released) delete entry.claim;
              else entry.unavailable = true;
              return { ok: false };
            }
            const resultType = own(value, "resultType"), nextToken = own(value, "requestState");
            let outcome: Outcome = { ok: true, value };
            if (resultType === "input_required" && typeof nextToken === "string") {
              const next = entries.get(hash(nextToken)); if (!next) throw invalid();
              const copy = { ...value as Record<string, unknown> }; delete copy.requestState;
              outcome = { ok: true, value: snapshot(stable(copy)), nextNonce: next.nonce };
            } else if (resultType === "complete" || (resultType !== "input_required" && Array.isArray(own(value, "content")))) entry.expires = completedAt + completedTtlMs;
            reserved.saved = outcome; write(id, entry); reserved.pending = false; return outcome;
          }).catch((): Outcome => {
            reserved.pending = false; reserved.saved = { ok: false };
            if (!closed) { try { write(id, entry); } catch { /* The durable uncertain reservation remains fail-closed. */ } }
            return reserved.saved;
          }); // Internal outcome never rejects, even if a duplicate's authorization fails first.
        }
        const outcome = await claim.outcome;
        live();
        if (!outcome.ok) throw invalid();
        return outcome.nextNonce === undefined ? outcome.value : snapshot(stable({ ...outcome.value as object, requestState: issue(outcome.nextNonce) }));
      } catch { throw invalid(); }
    },
    /** Whether an earlier revision's store still holds this token unexpired: that call was paused before a redeploy.
     * Read-only opens of other files; an unreadable predecessor proves nothing and answers false. */
    earlier(token: string): boolean {
      if (closed || typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
      const id = hash(token), time = Date.now();
      const sqlite = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => {
        exec(sql: string): void; close(): void; prepare(sql: string): { all(...args: string[]): Record<string, unknown>[] } } };
      for (const file of predecessors) {
        if (file === path || !existsSync(file)) continue;
        let old: InstanceType<typeof sqlite.DatabaseSync> | undefined;
        try {
          old = new sqlite.DatabaseSync(file, { readOnly: true }); // never writes -wal/-shm or runs recovery on a store another revision may serve
          old.exec("PRAGMA busy_timeout = 1000;");
          const expires = own(old.prepare("SELECT expires FROM mcp_continuations WHERE hash = ?").all(id)[0], "expires");
          if (typeof expires === "number" && expires > time) return true;
        } catch { /* not proof of a redeploy */ } finally { try { old?.close(); } catch { /* already closed */ } }
      }
      return false;
    },
    close(): void { if (closed) return; closed = true; entries.clear(); db?.close(); if (lock !== undefined) releaseLock(lock); },
  };
}
