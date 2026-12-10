// The code behind the how-to "Serve memory over HTTP": an HTTP bridge over any MemoryStore, so a
// service in any language can store and recall memory. Every tenant id comes from the caller's
// credential, never from the request. Each `### Step` on the page includes one range of this file.
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  InMemoryMemoryStore,
  createTenantScopedMemoryStore,
  type MemoryScope,
  type MemoryStore
} from "@omega/memory";

// Step 1: decide who is calling.
export interface Caller {
  readonly ownerId: string;
  readonly orgId: string;
  readonly workspaceId?: string;
}

export type Authenticate = (req: IncomingMessage) => Caller | undefined;

export function bearerTokens(callers: ReadonlyMap<string, Caller>): Authenticate {
  return (req) => {
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
    return token === undefined ? undefined : callers.get(token);
  };
}

export const DEMO_CALLERS = new Map<string, Caller>([ // (1)
  ["alice-token", { ownerId: "alice", orgId: "acme" }],
  ["bob-token", { ownerId: "bob", orgId: "acme" }],
  ["dan-token", { ownerId: "dan", orgId: "globex" }]
]);

// Step 2: bind every scope to the caller.
export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

type TenantIds = { ownerId?: string; orgId: string; workspaceId?: string };
const TENANT_ID = { user: "ownerId", org: "orgId", workspace: "workspaceId" } as const;
const nonemptyId = (id: unknown): id is string => typeof id === "string" && id.trim().length > 0;

function validatedCaller(caller: Caller): Caller {
  const { ownerId, orgId, workspaceId } = caller;
  if (!nonemptyId(ownerId) || !nonemptyId(orgId) || (workspaceId !== undefined && !nonemptyId(workspaceId))) {
    throw new HttpError(401, "caller needs valid ownerId and orgId, and workspaceId if supplied");
  }
  return { ownerId, orgId, ...(workspaceId === undefined ? {} : { workspaceId }) };
}

export function scopeFor(value: unknown, caller: Caller): { scope: MemoryScope; ids: TenantIds } {
  caller = validatedCaller(caller);
  if (value !== "user" && value !== "org" && value !== "workspace") {
    throw new HttpError(400, "scope must be user, org or workspace"); // (1)
  }
  const key = TENANT_ID[value];
  const id = caller[key];
  if (id === undefined) {
    throw new HttpError(400, `scope "${value}" needs the caller's ${key}`); // (2)
  }
  return { scope: value, ids: { orgId: caller.orgId, [key]: id } }; // (3)
}

// Step 3: a REST bridge over any MemoryStore.
type Body = Record<string, unknown>;

export function createMemoryBridge(store: MemoryStore) {
  return async (method: string, url: URL, caller: Caller, body: Body): Promise<unknown> => {
    caller = validatedCaller(caller);
    const tenant = createTenantScopedMemoryStore(store, caller, { tenancy: "multi-tenant" });
    const visible = async (scope?: MemoryScope) => (await tenant.list(scope))
      .filter((record) => record.orgId === caller.orgId && (scope === undefined || record.scope === scope)); // (1)
    if (method === "POST" && url.pathname === "/memory/put") {
      const { scope, ids } = scopeFor(body.scope, caller);
      const content = String(body.content ?? "");
      const record = await tenant.put({
        content, scope, ...ids, tags: [], importance: 0.5,
        metadata: { writtenBy: caller.ownerId } // (2)
      });
      return { id: record.id };
    }
    if (method === "POST" && url.pathname === "/memory/search") {
      const { scope, ids } = scopeFor(body.scope, caller);
      const limit = Math.min(20, Math.max(1, Number(body.limit) || 5));
      const text = String(body.query ?? "");
      const hits = await tenant.search({ text, scopes: [scope], ...ids, limit }); // (3)
      const results = hits.filter(({ record }) => record.orgId === caller.orgId && record.scope === scope)
        .slice(0, limit).map(({ record: { id, content }, score }) => ({ id, content, score }));
      return { results };
    }
    if (method === "GET" && url.pathname === "/memory/list") {
      const { scope } = scopeFor(url.searchParams.get("scope"), caller);
      const records = await visible(scope);
      return { records: records.map(({ id, scope, content }) => ({ id, scope, content })) };
    }
    const id = /^\/memory\/([^/]+)$/.exec(url.pathname)?.[1];
    if (method === "DELETE" && id !== undefined) {
      const record = (await visible()).find((r) => r.id === id);
      const writer = record?.ownerId ?? record?.metadata?.writtenBy; // (4)
      if (writer !== caller.ownerId) throw new HttpError(404, "no such memory for this caller");
      return { deleted: await tenant.delete(id) };
    }
    throw new HttpError(404, "no such route");
  };
}

// Step 4: read the body with a limit.
const MAX_BODY_BYTES = 64 * 1024;
const MAX_READ_BYTES = 1024 * 1024;

export async function readJson(req: IncomingMessage): Promise<Body> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes <= MAX_BODY_BYTES) chunks.push(chunk); // (1)
    if (bytes > MAX_READ_BYTES) {
      req.destroy(); // (2)
      throw new HttpError(413, "the body is over 64 KiB");
    }
  }
  if (bytes > MAX_BODY_BYTES) throw new HttpError(413, "the body is over 64 KiB");
  let body: unknown;
  try {
    const text = Buffer.concat(chunks).toString("utf8");
    body = text === "" ? {} : JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "the body is not a JSON object");
  }
  return body as Body;
}

// Step 5: serve it.
export function createMemoryServer(store: MemoryStore, authenticate: Authenticate): Server {
  const bridge = createMemoryBridge(store);
  return createServer(async (req, res) => {
    let status = 200;
    let payload: unknown;
    try {
      const authenticated = authenticate(req);
      if (authenticated === undefined) throw new HttpError(401, "unknown caller"); // (1)
      const caller = validatedCaller(authenticated);
      const body = await readJson(req);
      const url = new URL(req.url ?? "/", "http://memory");
      payload = await bridge(req.method ?? "GET", url, caller, body);
    } catch (error) {
      status = error instanceof HttpError ? error.status : 500;
      if (status === 500) console.error(error); // (2)
      payload = { error: error instanceof HttpError ? error.message : "internal error" };
    }
    if (status !== 200) res.setHeader("connection", "close"); // (3)
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));
  });
}

export async function main(port = 8787, store: MemoryStore = new InMemoryMemoryStore({ tenancy: "multi-tenant" })) { // (4)
  const server = createMemoryServer(store, bearerTokens(DEMO_CALLERS));
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve)); // (5)
  const { port: bound } = server.address() as AddressInfo;
  console.log(`memory bridge on http://127.0.0.1:${bound}`);
  return server;
}

if (process.argv[1] === import.meta.filename) await main();
