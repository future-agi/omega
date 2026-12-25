// Test plumbing, never shown on a page: a stand-in for a control plane that speaks omega-deploy/1, listening on
// 127.0.0.1 (the only address a docs test may reach). It answers the calls `omega deploy` makes under
// {base}/workspace/deployments with the shapes the deployments client reads, and records every exchange, so a test
// can check what the CLI sent. Ids, tokens and times are fixed: the same commands print the same lines.
//
//   POST   /workspace/deployments                               create a deployment or its next revision
//   GET    /workspace/deployments                               list
//   GET    /workspace/deployments/{id}                          one deployment, with its revisions
//   GET    /workspace/deployments/{id}/health                   its health
//   GET    /workspace/deployments/{id}/logs?source=...          runtime or build log, as server-sent events
//   POST   /workspace/deployments/{id}/revisions/{n}/rollback   serve revision n again
//   POST   /workspace/deployments/{id}/access-token             issue a new access token
//   DELETE /workspace/deployments/{id}                          delete
//
// A new revision is `building` until the next read of the deployment, which makes it `live`; a rollback is
// `deploying` until the next read in the same way.
//
// Started with `serveDeployments`, it also stands in for each live deployment's served project, on a second loopback
// listener. A deployment's URL is then that listener's address and a path named after the deployment; a page shows
// servedUrl's address in its place. There it answers the read `omega deploy rotate-token` makes before it rotates,
// only with the deployment's current access token, and records those requests apart from the control plane's:
//
//   GET    {the deployment's URL}/studio/v1/crons               the deployment's crons: none
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";

/** The workspace token the stand-in accepts: a placeholder, as every docs fixture uses. */
export const WORKSPACE_TOKEN = "test-token";
/** The deployment access tokens it issues, in order: one on create, then one per rotation. */
export const ACCESS_TOKENS: readonly string[] = ["test-access-token-1", "test-access-token-2", "test-access-token-3"];
/** The ids it gives the deployments it creates, in order. */
export const DEPLOYMENT_IDS: readonly string[] = ["dep-4b1f0c8e2a9d7f36", "dep-7d2e9a4c6b8f1035"];
/** The id of the delete operation it starts. */
export const DELETE_OPERATION_ID = "del-9c3e5a7b1d2f4086";
/**
 * Where a deployment's served project answers once it is live, as a page shows it. Nothing answers there: started with
 * serveDeployments, the stand-in gives the deployment a loopback URL of its own instead (servedUrls pairs the two).
 */
export function servedUrl(name: string, id: string): string {
  return `https://${servedLabel(name, id)}.deploy.example.com`;
}

/** A deployment's name and the hex of its id: the first label of its URL on a page, and its path on the stand-in. */
function servedLabel(name: string, id: string): string {
  return `${name}--${id.slice(4)}`;
}

const SCHEMA_VERSION = "omega-workspace-deployments/v1";
const START = Date.UTC(2026, 10, 2, 9, 0, 0);
/** The most crons a deployment takes, as a deployment's cron list says it. */
const CRON_LIMIT = 50;

export interface StubOptions {
  /** Also answer each live deployment's own URL, a loopback one, as the header describes. */
  readonly serveDeployments?: boolean;
}

export interface StubExchange {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly authorization: string | null;
  readonly idempotencyKey: string | null;
  readonly lastEventId: string | null;
  /** The request body as JSON, or null when there was none. */
  readonly body: unknown;
  readonly status: number;
  /** The JSON answer, or the event stream as text. */
  readonly answer: unknown;
}

export interface StubControlPlane {
  /** `http://127.0.0.1:<port>`: the base URL to pass as --control-plane. */
  readonly url: string;
  readonly exchanges: readonly StubExchange[];
  /** The requests sent to the deployments' own URLs, apart from the control plane's (only with serveDeployments). */
  readonly served: readonly StubExchange[];
  /** Each deployment's own URL as the stand-in gives it, with the URL a page shows for it; none without serveDeployments. */
  servedUrls(): readonly { readonly url: string; readonly shown: string }[];
  /** Answer the next rollback with 409 revision_conflict, as if this revision had gone live in between. */
  refuseNextRollback(liveRevision: number): void;
  /** Add a live deployment with `revisions` revisions, the newest live and the rest superseded. */
  seed(name: string, revisions: number): string;
  close(): Promise<void>;
}

type DeploymentStatus = "queued" | "building" | "deploying" | "live" | "failed";
type RevisionStatus = DeploymentStatus | "superseded";

interface RevisionRecord {
  readonly revision: number;
  status: RevisionStatus;
  readonly createdAt: string;
  liveAt: string | null;
  readonly bundle: { readonly sha256: string; readonly files: number | null };
}

interface OperationRecord {
  readonly action: "deploy" | "rollback" | "token_rotation";
  readonly revision: number;
  status: DeploymentStatus;
  readonly startedAt: string;
  endedAt: string | null;
}

interface DeploymentRecord {
  readonly id: string;
  readonly name: string;
  revision: number;
  status: DeploymentStatus;
  liveRevision: number | null;
  readonly createdAt: string;
  updatedAt: string;
  readonly revisions: RevisionRecord[];
  operation: OperationRecord | null;
  deleted: boolean;
  /** The access token the deployment accepts: the one issued last; null for a seeded deployment. */
  accessToken: string | null;
}

interface StubRequest {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly authorization: string | null;
  readonly idempotencyKey: string | null;
  readonly lastEventId: string | null;
  readonly body: unknown;
}

type Reply =
  | { readonly kind: "json"; readonly status: number; readonly body: unknown }
  | { readonly kind: "events"; readonly text: string };

function header(request: IncomingMessage, name: string): string | null {
  const value = request.headers[name];
  return typeof value === "string" ? value : null;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function json(status: number, body: unknown): Reply {
  return { kind: "json", status, body };
}

function refusal(status: number, code: string, message: string, detail?: Record<string, unknown>): Reply {
  return json(status, { schemaVersion: SCHEMA_VERSION, error: { code, message, ...(detail === undefined ? {} : { detail }) } });
}

/** How many regular files a tar.gz holds, read from its tar headers; null when it is not one. */
export function countFiles(archive: Buffer): number | null {
  let tar: Buffer;
  try { tar = gunzipSync(archive); } catch { return null; }
  let files = 0;
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const block = tar.subarray(offset, offset + 512);
    if (block.every((byte) => byte === 0)) break;
    const sizeText = block.subarray(124, 136).toString("ascii").replace(/\0/g, "").trim();
    const size = sizeText === "" ? 0 : Number.parseInt(sizeText, 8);
    const type = block[156] ?? 0;
    // "0" (48) or NUL is a regular file; long names and pax headers are not counted.
    if (type === 48 || type === 0) files += 1;
    offset += 512 + Math.ceil((Number.isFinite(size) ? size : 0) / 512) * 512;
  }
  return files;
}

/** A listener on 127.0.0.1 that answers with `route` and records each exchange in `log`. */
async function listen(route: (request: StubRequest) => Reply, log: StubExchange[]): Promise<{ readonly url: string; close(): Promise<void> }> {
  const server = createServer((incoming: IncomingMessage, response: ServerResponse) => {
    let raw = "";
    incoming.setEncoding("utf8");
    incoming.on("data", (chunk: string) => { raw += chunk; });
    incoming.on("end", () => {
      const url = new URL(incoming.url ?? "/", "http://127.0.0.1");
      let body: unknown = null;
      if (raw !== "") { try { body = JSON.parse(raw) as unknown; } catch { body = raw; } }
      const request: StubRequest = {
        method: incoming.method ?? "GET",
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        authorization: header(incoming, "authorization"),
        idempotencyKey: header(incoming, "idempotency-key"),
        lastEventId: header(incoming, "last-event-id"),
        body
      };
      const reply = route(request);
      if (reply.kind === "json") {
        log.push({ ...request, status: reply.status, answer: reply.body });
        response.writeHead(reply.status, { "content-type": "application/json" });
        response.end(JSON.stringify(reply.body));
      } else {
        log.push({ ...request, status: 200, answer: reply.text });
        response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
        response.end(reply.text);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    })
  };
}

export async function startStubControlPlane(options: StubOptions = {}): Promise<StubControlPlane> {
  const exchanges: StubExchange[] = [];
  const served: StubExchange[] = [];
  const deployments: DeploymentRecord[] = [];
  /** The deployments' own listener, with serveDeployments; until then, and without it, a deployment's URL is servedUrl's. */
  let servedBase: string | null = null;
  const urlOf = (item: DeploymentRecord) => servedBase === null ? servedUrl(item.name, item.id) : `${servedBase}/${servedLabel(item.name, item.id)}`;
  const replays = new Map<string, Reply>();
  let minute = 0;
  let issued = 0;
  let refuseNext: number | null = null;
  const now = () => new Date(START + minute * 60_000).toISOString();
  const tick = () => { minute += 1; return now(); };

  const listed = () => deployments.filter((item) => !item.deleted);
  const nextToken = () => ACCESS_TOKENS[Math.min(issued++, ACCESS_TOKENS.length - 1)] ?? "test-access-token";

  const summary = (item: DeploymentRecord) => ({
    id: item.id,
    name: item.name,
    revision: item.revision,
    status: item.status,
    url: item.liveRevision === null ? null : urlOf(item),
    studioUrl: null,
    message: null,
    urlReach: item.liveRevision === null ? null : "network",
    urlNote: null,
    liveRevision: item.liveRevision,
    revisionCount: item.revisions.length,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt
  });

  const detail = (item: DeploymentRecord) => ({
    schemaVersion: SCHEMA_VERSION,
    ...summary(item),
    revisions: [...item.revisions].sort((left, right) => right.revision - left.revision).map((revision) => ({
      revision: revision.revision,
      status: revision.status,
      message: null,
      changeMessage: null,
      createdAt: revision.createdAt,
      liveAt: revision.liveAt,
      failedAt: null,
      bundle: { sha256: revision.bundle.sha256, files: revision.bundle.files }
    })),
    operation: item.operation === null ? null : { ...item.operation, message: null }
  });

  /** A read of the deployment finishes the change in progress: its revision goes live, the one before it is superseded. */
  const advance = (item: DeploymentRecord) => {
    if (item.status !== "building" && item.status !== "deploying") return;
    const at = tick();
    for (const revision of item.revisions) if (revision.status === "live" && revision.revision !== item.revision) revision.status = "superseded";
    const target = item.revisions.find((revision) => revision.revision === item.revision);
    if (target !== undefined) { target.status = "live"; target.liveAt = at; }
    item.liveRevision = item.revision;
    item.status = "live";
    item.updatedAt = at;
    if (item.operation !== null) { item.operation.status = "live"; item.operation.endedAt = at; }
  };

  const create = (request: StubRequest): Reply => {
    const key = request.idempotencyKey;
    if (key === null) return refusal(400, "idempotency_key_required", "Send an Idempotency-Key with every change.");
    const replay = replays.get(key);
    if (replay !== undefined) return replay;
    const body = record(request.body);
    const bundle = record(body === undefined ? undefined : body.bundle);
    const name = body === undefined ? undefined : body.name;
    const sha256 = bundle === undefined ? undefined : bundle.sha256;
    const data = bundle === undefined ? undefined : bundle.data;
    if (body === undefined || body.protocol !== "omega-deploy/1" || body.kind !== "project" || typeof name !== "string" ||
      bundle === undefined || bundle.format !== "tar+gzip" || typeof sha256 !== "string" || typeof data !== "string") {
      return refusal(400, "invalid_request", "The request is not an omega-deploy/1 project deployment.");
    }
    const at = tick();
    let item = listed().find((candidate) => candidate.name === name);
    let accessToken: string | undefined;
    if (item === undefined) {
      const id = DEPLOYMENT_IDS[deployments.length] ?? `dep-${String(deployments.length).padStart(16, "0")}`;
      accessToken = nextToken();
      item = { id, name, revision: 0, status: "queued", liveRevision: null, createdAt: at, updatedAt: at, revisions: [], operation: null, deleted: false, accessToken };
      deployments.push(item);
    }
    const revision = item.revisions.length + 1;
    item.revisions.push({ revision, status: "building", createdAt: at, liveAt: null, bundle: { sha256, files: countFiles(Buffer.from(data, "base64")) } });
    item.revision = revision;
    item.status = "building";
    item.updatedAt = at;
    item.operation = { action: "deploy", revision, status: "building", startedAt: at, endedAt: null };
    // A replay of the same key answers the same deployment, without the one-time token.
    replays.set(key, json(202, summary(item)));
    return json(202, { ...summary(item), ...(accessToken === undefined ? {} : { accessToken }) });
  };

  const rollback = (item: DeploymentRecord, target: number, request: StubRequest): Reply => {
    if (request.idempotencyKey === null) return refusal(400, "idempotency_key_required", "Send an Idempotency-Key with every change.");
    if (refuseNext !== null) {
      const live = refuseNext;
      refuseNext = null;
      return refusal(409, "revision_conflict", `Revision ${live} is live now.`, { liveRevision: live });
    }
    if (item.status !== "live") return refusal(409, "deployment_busy", "Another change to this deployment is running.");
    const expected = record(request.body)?.expectedRevision;
    if (expected !== item.liveRevision) {
      return refusal(409, "revision_conflict", `Revision ${item.liveRevision ?? "none"} is live now.`, { liveRevision: item.liveRevision });
    }
    const chosen = item.revisions.find((revision) => revision.revision === target);
    if (chosen === undefined) return refusal(404, "not_found", `No revision ${target}.`);
    if (chosen.status !== "superseded") {
      return refusal(409, "revision_conflict", `Revision ${target} never went live; only a revision that served before can be rolled back to.`);
    }
    const at = tick();
    item.revision = target;
    item.status = "deploying";
    item.updatedAt = at;
    item.operation = { action: "rollback", revision: target, status: "deploying", startedAt: at, endedAt: null };
    return json(202, detail(item));
  };

  const rotate = (item: DeploymentRecord, request: StubRequest): Reply => {
    const key = request.idempotencyKey;
    if (key === null) return refusal(400, "idempotency_key_required", "Send an Idempotency-Key with every change.");
    const replay = replays.get(key);
    if (replay !== undefined) return replay;
    const at = tick();
    item.updatedAt = at;
    item.operation = { action: "token_rotation", revision: item.liveRevision ?? item.revision, status: "live", startedAt: at, endedAt: at };
    replays.set(key, json(200, detail(item)));
    const accessToken = nextToken();
    item.accessToken = accessToken;
    return json(200, { ...detail(item), accessToken });
  };

  const remove = (item: DeploymentRecord, request: StubRequest): Reply => {
    const key = request.idempotencyKey;
    if (key === null) return refusal(400, "idempotency_key_required", "Send an Idempotency-Key with every change.");
    const at = tick();
    item.deleted = true;
    return json(202, {
      schemaVersion: SCHEMA_VERSION,
      deployment: { id: item.id, name: item.name },
      operation: { id: DELETE_OPERATION_ID, kind: "delete", status: "deleting", idempotencyKey: key, acceptedAt: at }
    });
  };

  const event = (name: string, data: unknown, id?: number) => `${id === undefined ? "" : `id: ${id}\n`}event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

  const logs = (item: DeploymentRecord, request: StubRequest): Reply => {
    const source = request.query.source;
    if (source === "runtime") {
      const live = item.liveRevision;
      if (live === null) return { kind: "events", text: event("end", { reason: "nothing is running" }) };
      const tail = request.query.tail === undefined ? undefined : Number(request.query.tail);
      const lines = [
        `Omega agent server: ${item.name}, 1 entry (support)`,
        "  URL     http://127.0.0.1:8080  (listening on all interfaces; health: /health, API: /studio/v1)",
        "  Token   Authorization: Bearer <the token whose digest is in OMEGA_SERVE_TOKEN>",
        "  Store   /data/studio.sqlite",
        "Ready: omega serve answers on http://127.0.0.1:8080",
        "  Studio  http://127.0.0.1:8080/",
        "  Token   OMEGA_SERVE_TOKEN  (the variable's name; the token itself is not printed)",
        "  Agents  support",
        "  Try     curl -fsS http://127.0.0.1:8080/health"
      ];
      const shown = tail === undefined || !Number.isFinite(tail) ? lines : lines.slice(Math.max(0, lines.length - tail));
      const at = now();
      return {
        kind: "events",
        text: ": stream open\n\n" + shown.map((line) => event("log", { at, line, source: "runtime", revision: live })).join("") +
          event("end", { reason: request.query.follow === "true" ? "container stopped" : "complete" })
      };
    }
    if (source === "build") {
      const number = request.query.revision === undefined ? item.revision : Number(request.query.revision);
      const revision = item.revisions.find((candidate) => candidate.revision === number);
      if (revision === undefined) return refusal(404, "not_found", `No revision ${request.query.revision ?? ""}.`);
      const after = Number(request.lastEventId ?? request.query.after ?? "0");
      const lines = [
        `Received the bundle: ${revision.bundle.files ?? "?"} files, sha256 ${revision.bundle.sha256.slice(0, 12)}`,
        `Built the image for revision ${revision.revision}`,
        "Checked entry support: it loads",
        `Revision ${revision.revision} went live`
      ];
      const at = revision.createdAt;
      const frames = lines.map((line, index) => ({ seq: index + 1, line }))
        .filter((frame) => frame.seq > (Number.isFinite(after) ? after : 0))
        .map((frame) => event("log", { seq: frame.seq, at, line: frame.line, source: "build", revision: revision.revision }, frame.seq));
      return { kind: "events", text: frames.join("") + event("end", { reason: "complete" }) };
    }
    return refusal(400, "invalid_request", "source is build or runtime.");
  };

  const route = (request: StubRequest): Reply => {
    if (request.authorization !== `Bearer ${WORKSPACE_TOKEN}`) return refusal(401, "unauthorized", "The token was not accepted.");
    const parts = request.path.split("/").filter((part) => part !== "");
    if (parts[0] !== "workspace" || parts[1] !== "deployments") return refusal(404, "not_found", "No such route.");
    const [, , id, resource, number, action] = parts;
    if (id === undefined) {
      if (request.method === "GET") return json(200, { schemaVersion: SCHEMA_VERSION, deployments: listed().map(summary) });
      if (request.method === "POST") return create(request);
      return refusal(405, "method_not_allowed", "Use GET or POST.");
    }
    const item = listed().find((candidate) => candidate.id === id);
    if (item === undefined) return refusal(404, "not_found", "No such deployment.");
    if (resource === undefined) {
      if (request.method === "GET") { advance(item); return json(200, detail(item)); }
      if (request.method === "DELETE") return remove(item, request);
      return refusal(405, "method_not_allowed", "Use GET or DELETE.");
    }
    if (resource === "health" && request.method === "GET") {
      const live = item.liveRevision;
      return json(200, {
        health: { status: live === null ? "unavailable" : "ok", httpStatus: live === null ? null : 200, revision: live, checkedAt: now() },
        liveRevision: live
      });
    }
    if (resource === "logs" && request.method === "GET") return logs(item, request);
    if (resource === "revisions" && action === "rollback" && request.method === "POST") return rollback(item, Number(number), request);
    if (resource === "access-token" && request.method === "POST") return rotate(item, request);
    return refusal(404, "not_found", "No such route.");
  };

  /** A live deployment's own URL: its crons (none), read with its current access token only, as its server answers. */
  const serve = (request: StubRequest): Reply => {
    const [label, ...rest] = request.path.split("/").filter((part) => part !== "");
    const item = listed().find((candidate) => candidate.liveRevision !== null && servedLabel(candidate.name, candidate.id) === label);
    if (item === undefined) return json(404, { error: { code: "not_found", message: "No deployment answers here." } });
    if (item.accessToken === null || request.authorization !== `Bearer ${item.accessToken}`) {
      return json(401, { error: { code: "unauthorized", message: "This request carries no valid bearer token for this agent server.", details: { expects: "serve_token" } } });
    }
    if (request.method === "GET" && rest.join("/") === "studio/v1/crons") return json(200, { crons: [], limit: CRON_LIMIT });
    return json(404, { error: { code: "not_found", message: "route not found" } });
  };

  const controlPlane = await listen(route, exchanges);
  const deploymentHost = options.serveDeployments === true ? await listen(serve, served) : undefined;
  servedBase = deploymentHost?.url ?? null;

  return {
    url: controlPlane.url,
    exchanges,
    served,
    servedUrls() {
      const base = servedBase;
      return base === null ? [] : deployments.map((item) => ({ url: `${base}/${servedLabel(item.name, item.id)}`, shown: servedUrl(item.name, item.id) }));
    },
    refuseNextRollback(liveRevision) { refuseNext = liveRevision; },
    seed(name, count) {
      const at = tick();
      const id = DEPLOYMENT_IDS[deployments.length] ?? `dep-${String(deployments.length).padStart(16, "0")}`;
      const revisions: RevisionRecord[] = [];
      for (let revision = 1; revision <= count; revision += 1) {
        revisions.push({ revision, status: revision === count ? "live" : "superseded", createdAt: at, liveAt: at, bundle: { sha256: "0".repeat(64), files: 3 } });
      }
      deployments.push({
        id, name, revision: count, status: "live", liveRevision: count, createdAt: at, updatedAt: at, revisions,
        operation: { action: "deploy", revision: count, status: "live", startedAt: at, endedAt: at }, deleted: false, accessToken: null
      });
      return id;
    },
    close: async () => {
      await controlPlane.close();
      await deploymentHost?.close();
    }
  };
}
