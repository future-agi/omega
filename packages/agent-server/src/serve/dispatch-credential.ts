import { createHash, createPublicKey, verify } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { canonicalJson } from "@omega/core";
import type { StudioDevStore } from "@omega/studio";
import { findOperation, isJsonValue } from "@omega/studio-protocol";
import type { ServeDeploymentStamp } from "./health.js";

const operations = new Set(["createRun", "createThreadRun", "createRunStream", "createThreadRunStream"]);
const cronMethods: ReadonlyMap<string, string> = new Map([["createCron", "POST"], ["createThreadCron", "POST"], ["listCrons", "GET"], ["deleteCron", "DELETE"]]);
const inbox: ReadonlyMap<string, string> = new Map([["listInterrupts", "GET"], ["resolveInterrupt", "POST"]]);
/** A dispatch-resolved decision is at most this many bytes (DI-6); larger bodies are refused before consume. */
export const DISPATCH_DECISION_BYTES = 64 * 1024;
function inboxOperation(path: string, method?: string) {
  const id = findOperation((method ?? "").toLowerCase(), path)?.operationId;
  return id !== undefined && inbox.get(id) === method ? id : undefined;
}
function cronOperation(path: string, method?: string) {
  if (path === "/studio/v1/crons") return method === "GET" ? "listCrons" : "createCron";
  if (/^\/studio\/v1\/threads\/[^/]+\/crons$/.test(path)) return "createThreadCron";
  if (/^\/studio\/v1\/crons\/[^/]+$/.test(path)) return "deleteCron";
  return undefined;
}
/** Run and cron paths serve only dispatch callers or the token holder: their preflights are never answered. */
export function isDispatchOnlyPath(path: string): boolean {
  return cronOperation(path) !== undefined || operations.has(findOperation("post", path)?.operationId ?? "");
}
/**
 * Every path a dispatch credential can name, including the interrupt inbox (DI-4). A dispatch credential on a
 * browser-originated request (any Origin header) to one of these is refused before consume. The inbox is shared
 * with browser consoles, so its ordinary preflights stay with the origin policy (see isDispatchOnlyPath).
 */
export function isDispatchPath(path: string): boolean {
  return isDispatchOnlyPath(path) || inboxOperation(path, "GET") !== undefined || inboxOperation(path, "POST") !== undefined;
}
const fields = "v ten aud rev op entry thread sub iat exp jti bh".split(" ");
function decode(s: unknown, size?: number) {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]+$/.test(s)) return undefined;
  const bytes = Buffer.from(s, "base64url");
  return bytes.toString("base64url") === s && (size === undefined || bytes.length === size) ? bytes : undefined;
}
function claims(bytes: Buffer) {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || fields.some(k => !Object.hasOwn(parsed, k))) return;
  // JSON syntax has been checked. Scan *all* string tokens (including values) in this flat object;
  // each colon following a string is a member, even if an escaped key decoded to an earlier name.
  const members = [...text.matchAll(/"(?:\\[\s\S]|[^"\\])*"\s*(:)?/g)].filter(m => m[1]);
  const cronOp = cronMethods.has(parsed.op), resolveOp = parsed.op === "resolveInterrupt", scoped = Object.hasOwn(parsed, "scope");
  // DI-7: only an inbox credential may carry scope, its one value is "deployment", and it requires a signed deployment claim.
  if (scoped && (!inbox.has(parsed.op) || (Object.hasOwn(parsed, "scope") ? parsed.scope : undefined) !== "deployment" || !Object.hasOwn(parsed, "deployment") || typeof parsed.deployment !== "string" || !parsed.deployment)) return;
  if (members.length !== fields.length + Number(cronOp || resolveOp) + (scoped ? 2 : 0) || (cronOp && (!Object.hasOwn(parsed, "cron") || !(parsed.cron === null || typeof parsed.cron === "string"))) ||
      (resolveOp && (!Object.hasOwn(parsed, "interrupt") || typeof parsed.interrupt !== "string" || !parsed.interrupt))) return;
  const { v, ten, aud, rev, op, entry, thread, sub, iat, exp, jti, bh } = parsed;
  if (v !== 1 || typeof ten !== "string" || typeof aud !== "string" || !Number.isSafeInteger(rev) || (!operations.has(op) && !cronOp && !inbox.has(op)) ||
      !(entry === null || typeof entry === "string") || !(thread === null || typeof thread === "string") ||
      typeof sub !== "string" || !sub || [...sub].length > 128 || /[:\p{Cc}]/u.test(sub) || !Number.isSafeInteger(iat) ||
      !Number.isSafeInteger(exp) || exp <= iat || exp - iat > 30 || !decode(jti, 16) || !decode(bh, 32)) return;
  return { ten, aud, rev, op, entry, thread, sub, iat, exp, jti, bh, cronOp, cron: cronOp ? parsed.cron : null, interrupt: resolveOp ? parsed.interrupt as string : null,
    deployment: scoped ? parsed.deployment as string : null };
}
/** Read the verification keys once, then bind admission only to the deployment's own durable run store. */
export function configureDispatch(env: NodeJS.ProcessEnv) {
  const keys = (Object.hasOwn(env, "OMEGA_DISPATCH_PUBLIC_KEYS") ? env.OMEGA_DISPATCH_PUBLIC_KEYS : undefined)?.split(",").map((s, _, all) => {
    const raw = decode(s, 32);
    if (!raw || all.length > 2) throw new Error("Invalid OMEGA_DISPATCH_PUBLIC_KEYS");
    return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") }, format: "jwk" });
  });
  const tenant = Object.hasOwn(env, "OMEGA_DEPLOY_TENANT") ? env.OMEGA_DEPLOY_TENANT : undefined;
  return (store: StudioDevStore, stamp: ServeDeploymentStamp | null, fenced?: (write: () => number) => number) => {
    if (!keys || !tenant || !stamp || !fenced || !store.ownsCoreRecords) return undefined;
    const db = store.sqlite;
    db.exec(`CREATE TABLE IF NOT EXISTS serve_dispatch_jti(jti TEXT PRIMARY KEY, exp INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS serve_dispatch_exp ON serve_dispatch_jti(exp);
      CREATE TABLE IF NOT EXISTS serve_dispatch_runs(run_id TEXT PRIMARY KEY, tenant TEXT NOT NULL, actor TEXT NOT NULL, aud TEXT);
      CREATE TABLE IF NOT EXISTS serve_deployment_tenants(deployment TEXT PRIMARY KEY, tenant TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS serve_run_deployments(run_id TEXT PRIMARY KEY, deployment TEXT NOT NULL, tenant TEXT NOT NULL)`);
    // DI-7: a run belongs to the deployment whose runtime stamped it when it started (a new row, or a queued row taken up), in that
    // deployment's tenant. The store writes the record itself, once; no request names it, and a later resume never moves it.
    // A deployment is bound to the first tenant that enabled dispatch for it on this store. Runs before this: no record, in no scope.
    const record = `INSERT OR IGNORE INTO serve_run_deployments(run_id,deployment,tenant) SELECT NEW.id, deployment, tenant FROM serve_deployment_tenants
      WHERE deployment = json_extract(NEW.owner_runtime, '$.deploymentId');`;
    db.exec(`CREATE TRIGGER IF NOT EXISTS serve_run_deployment_insert AFTER INSERT ON studio_runs WHEN json_valid(NEW.owner_runtime) BEGIN ${record} END;
      CREATE TRIGGER IF NOT EXISTS serve_run_deployment_dequeue AFTER UPDATE OF owner_runtime ON studio_runs
        WHEN OLD.status = 'queued' AND json_valid(NEW.owner_runtime) BEGIN ${record} END`);
    // A second tenant for the same deployment name on this store is a conflict: from then on no new run of it is in any tenant's scope
    // (the empty tenant matches none), rather than attributing one tenant's runs to the other.
    db.prepare(`INSERT INTO serve_deployment_tenants(deployment,tenant) VALUES(?,?)
      ON CONFLICT(deployment) DO UPDATE SET tenant='' WHERE tenant<>excluded.tenant`).run(stamp.name, tenant);
    const deployed = db.prepare("SELECT deployment, tenant FROM serve_run_deployments WHERE run_id=?");
    // A run that carries on a decision's state update continues a run that is already in a deployment's scope: it joins that scope.
    const carriedOnDeployment = db.prepare("INSERT OR IGNORE INTO serve_run_deployments(run_id,deployment,tenant) SELECT ?, deployment, tenant FROM serve_run_deployments WHERE run_id=?");
    const inDeployment = (runId: string | undefined) => {
      const row = runId === undefined ? undefined : deployed.get(runId) as { deployment?: unknown; tenant?: unknown } | undefined;
      return row !== undefined && Object.hasOwn(row, "deployment") && row.deployment === stamp.name && Object.hasOwn(row, "tenant") && row.tenant === tenant;
    };
    // A table written before the deployment was recorded gains the column; its rows keep a null aud and are owned by no one.
    if (!(db.prepare("PRAGMA table_info(serve_dispatch_runs)").all() as { name?: unknown }[]).some(column => column.name === "aud")) {
      db.exec("ALTER TABLE serve_dispatch_runs ADD COLUMN aud TEXT");
    }
    // The start record is written once, by this server, from the verified credential; no request can write or replace it.
    const started = db.prepare("INSERT INTO serve_dispatch_runs(run_id,tenant,actor,aud) VALUES(?,?,?,?) ON CONFLICT(run_id) DO NOTHING");
    const starter = db.prepare("SELECT tenant, actor, aud FROM serve_dispatch_runs WHERE run_id=?");
    const interruptRun = (id: string) => {
      try { const row = db.prepare("SELECT run_id FROM studio_interrupts WHERE id=?").get(id) as { run_id?: unknown } | undefined; return typeof row?.run_id === "string" ? row.run_id : undefined; }
      catch { return undefined; } // No interrupt table yet: nothing is owned.
    };
    // Owned iff the server-written start record has exactly this verified tenant, subject and deployment (aud).
    // No record (UI, token, legacy) or another deployment on the same store: not owned.
    const owns = (actor: string) => (runId: string | undefined) => {
      const row = runId === undefined ? undefined : starter.get(runId) as { tenant?: unknown; actor?: unknown; aud?: unknown } | undefined;
      return row !== undefined && Object.hasOwn(row, "tenant") && row.tenant === tenant && Object.hasOwn(row, "actor") && row.actor === actor
        && Object.hasOwn(row, "aud") && row.aud === stamp.name;
    };
    const insert = db.prepare("INSERT INTO serve_dispatch_jti(jti,exp) VALUES(?,?) ON CONFLICT(jti) DO NOTHING");
    const prune = db.prepare("DELETE FROM serve_dispatch_jti WHERE rowid IN (SELECT rowid FROM serve_dispatch_jti WHERE exp < ? LIMIT 64)");
    const admit = async (bearer: string, req: IncomingMessage, path: string, read: () => Promise<Buffer | undefined>) => {
      const match = /^omega-dispatch\.v1\.([\w-]+)\.([\w-]+)$/.exec(bearer);
      const p = decode(match?.[1]), sig = decode(match?.[2], 64);
      if (!p || !sig || req.headersDistinct.authorization?.length !== 1 || !keys.some(key => verify(null, p, key, sig))) return 401;
      let c: ReturnType<typeof claims>;
      try { c = claims(p); } catch { return 401; }
      const now = () => Math.floor(Date.now() / 1000);
      if (!c || c.iat > now() + 5 || c.exp <= now()) return 401;
      const operation = findOperation("post", path), segments = path.split("/"), inboxRoute = inboxOperation(path, req.method);
      const target = Object.hasOwn(req, "url") ? req.url : undefined;
      const cronRoute = cronOperation(path, req.method);
      // Compare the entire request target, not just its pathname: no queries (even an empty '?').
      if (req.method !== (cronMethods.get(c.op) ?? inbox.get(c.op) ?? "POST") || target !== path || path.includes("%") || c.ten !== tenant || c.aud !== stamp.name || c.rev !== stamp.revision ||
          (c.deployment !== null && c.deployment !== stamp.name) ||
          (c.cronOp ? cronRoute : inbox.has(c.op) ? inboxRoute : operation?.operationId) !== c.op ||
          (inboxRoute === "resolveInterrupt" ? segments[4] : null) !== c.interrupt || (cronRoute === "deleteCron" ? segments[4] : null) !== c.cron ||
          (segments[3] === "threads" ? segments[4] : null) !== c.thread ||
          ["x-http-method-override", "x-method-override", "x-http-method"].some(h => Object.hasOwn(req.headers, h))) return 403;
      const body = await read();
      if ((c.op === "listCrons" || c.op === "deleteCron" || c.op === "listInterrupts") && body?.length !== 0) return 400;
      if (c.op === "resolveInterrupt" && (!body || body.length > DISPATCH_DECISION_BYTES)) return 413;
      if (!body) return 403;
      try {
        const value = body.length ? JSON.parse(body.toString("utf8")) : null;
        const entry = value != null && Object.hasOwn(value, "entry") ? value.entry : null;
        if (!isJsonValue(value) || entry !== c.entry || createHash("sha256").update(body.length ? canonicalJson(value) : "").digest("base64url") !== c.bh) return 403;
      } catch { return 403; }
      const { sub, exp, jti, iat } = c, actor = `dispatch:${sub}`;
      // DI-5: an unknown interrupt, another subject's (or deployment's) and another tenant's take the same lookups and the same 403.
      const inScope = c.deployment === null ? owns(actor) : inDeployment;
      if (c.interrupt !== null && !inScope(interruptRun(c.interrupt))) return 403;
      return { body, tenant, op: c.op as string, mount: c.cronOp ? "crons" : "studio", principal: { kind: "dispatch" as const, id: actor },
        owns: inScope, scope: c.deployment === null ? null : "deployment" as const, thread: c.thread as string | null, recordStart: (runId: string) => { if (operations.has(c.op)) started.run(runId, tenant, actor, stamp.name); },
        // A resolve whose answer names a new run (a state update, Command(resume, update), is one case, not the only one) carries
        // the owned waiting run on in that NEW run: it is the same conversation, so it gets the same start record. Only a resolve
        // takes one, and admission above already proved this subject owns the interrupt's run.
        recordCarryOn: (runId: string, waitedRunId: string) => { if (c.op === "resolveInterrupt") { started.run(runId, tenant, actor, stamp.name); carriedOnDeployment.run(runId, waitedRunId); } }, consume: () => {
        const status = fenced(() => {
          const t = now(); // Sample only after the managed writer lock and its admission check.
          if (exp <= t || iat > t + 5) return 401;
          prune.run(t - 600);
          return Number(insert.run(jti, exp).changes) === 1 ? 0 : 409;
        });
        if (status === 0) process.stderr.write(`omega serve: dispatch ${JSON.stringify({ jti: jti.slice(0, 8), sub })}\n`);
        return status;
      } };
    };
    return Object.assign(admit, { tenant });
  };
}
