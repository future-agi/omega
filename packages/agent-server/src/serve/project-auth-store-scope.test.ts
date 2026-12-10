// Opt-in `auth.storeScope: "principal"`: a project auth policy (Python or native) gets per-user store namespaces from the
// authenticated `storeNamespacePrefix` attribute. Real startup, HTTP, SQLite and python3 child processes; the Python
// worker is a small fake `omega_client.auth_serve` written into the project root, never the real one.
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { InMemoryMemoryStore } from "@omega/core";
import { parseStudioProjectManifest } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer, type AgentServerOptions } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-store-scope-deployment-token-000000000";
const ERROR = "Invalid project auth configuration";
const ITEMS = "/studio/v1/store/items";
const SEARCH = `${ITEMS}/search`;
const NAMESPACES = "/studio/v1/store/namespaces";
const FORBIDDEN = { status: 403, body: { error: { code: "forbidden", message: "Store access refused." } } };

const AUTH_SERVE = `import json, os, runpy, sys
spec = runpy.run_path(sys.argv[1])[sys.argv[2]]
def send(value):
    sys.stdout.write(json.dumps(value))
    sys.stdout.write("\\n")
    sys.stdout.flush()
send({"protocol": "omega-auth/1", "ready": True, "handlers": ["*"]})
while True:
    line = sys.stdin.readline()
    if not line:
        break
    spec["reply"](json.loads(line), send)
`;
// The user and the claimed prefix come from request headers; the fake worker stands in for a verified identity.
const AUTH_PY = `import json
def reply(message, send):
    if message["op"] == "authenticate":
        headers = message["request"]["headers"]
        user = headers.get("x-user")
        if not user:
            send({"id": message["id"], "user": None})
        elif "x-prefix" in headers:
            send({"id": message["id"], "user": {"id": user, "attributes": {"storeNamespacePrefix": json.loads(headers["x-prefix"])}}})
        else:
            send({"id": message["id"], "user": {"id": user, "attributes": {"team": "py"}}})
    else:
        send({"id": message["id"], "decision": {"allow": True}})
auth = {"reply": reply}
`;
const MJS_AUTH = (extra = "") => `export const auth = {
  authenticate: ({ headers }) => headers['x-user'] ? { kind: 'user', id: headers['x-user'],
    attributes: headers['x-prefix'] ? { storeNamespacePrefix: JSON.parse(headers['x-prefix']) } : { team: 'js' } } : null,
  auth: { store: () => ({ allow: true }) }${extra}
};`;

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});
type Kind = "py" | "mjs";
async function project(kind: Kind, declaration: Record<string, unknown>, source?: string): Promise<string> {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await realpath(await mkdtemp(path.join(SCRATCH, "store-scope-")));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }],
    auth: { path: kind === "py" ? "./auth.py:auth" : "./auth.mjs:auth", ...declaration }
  }));
  if (kind === "py") {
    await mkdir(path.join(dir, "omega_client"), { recursive: true });
    await writeFile(path.join(dir, "omega_client", "__init__.py"), "");
    await writeFile(path.join(dir, "omega_client", "auth_serve.py"), AUTH_SERVE);
    await writeFile(path.join(dir, "auth.py"), source ?? AUTH_PY);
  } else await writeFile(path.join(dir, "auth.mjs"), source ?? MJS_AUTH());
  return dir;
}
function options(dir: string, extra: Partial<AgentServerOptions> = {}): AgentServerOptions {
  return { projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"),
    env: { ...process.env, OMEGA_RUN_SOURCE: "check" }, ...extra };
}
async function serve(dir: string, extra: Partial<AgentServerOptions> = {}) {
  const server = await startAgentServer(options(dir, extra));
  cleanups.push(() => server.close());
  const as = (user: string, prefix?: unknown) => async (method: string, route: string, body?: unknown) => {
    const response = await fetch(server.url + route, { method, headers: { "content-type": "application/json", "x-user": user,
      ...(prefix === undefined ? {} : { "x-prefix": JSON.stringify(prefix) }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };
  return { server, as };
}
const itemUrl = (namespace: string[], key = "k") => `${ITEMS}?${new URLSearchParams({ namespace: JSON.stringify(namespace), key })}`;
const put = (namespace: string[], key = "k") => ({ namespace, key, value: { text: "hello" } });
const own = (id: string) => ["users", id];

describe.each<Kind>(["py", "mjs"])("storeScope principal (%s policy)", kind => {
  it("isolates two users: get, delete, search and list stay inside the caller's prefix", async () => {
    const { as } = await serve(await project(kind, { storeScope: "principal" }));
    const alice = as("alice", own("alice")), bob = as("bob", own("bob"));
    expect((await alice("PUT", ITEMS, put(["users", "alice", "notes"]))).status).toBe(200);
    expect((await bob("PUT", ITEMS, put(["users", "bob", "notes"]))).status).toBe(200);
    expect((await bob("GET", itemUrl(["users", "alice", "notes"]))).status).toBe(404);
    expect((await bob("PUT", ITEMS, put(["users", "alice", "notes"], "stolen"))).status).toBe(404);
    const search = await bob("POST", SEARCH, { namespace_prefix: ["users"] });
    expect(search.status).toBe(200);
    expect(JSON.stringify(search.body)).not.toContain("alice");
    expect(JSON.stringify(search.body)).toContain("bob");
    const listed = await bob("POST", NAMESPACES, {});
    expect(JSON.stringify(listed.body)).not.toContain("alice");
    expect(JSON.stringify(listed.body)).toContain("bob");
    expect((await bob("DELETE", itemUrl(["users", "alice", "notes"]))).status).toBe(404);
    expect((await alice("GET", itemUrl(["users", "alice", "notes"]))).status).toBe(200);
  }, 60_000);

  it.each([
    ["missing prefix", undefined], ["empty list", []], ["wildcard", ["users", "*"]],
    ["nine segments", Array.from({ length: 9 }, (_, index) => `s${index}`)], ["non-string segment", ["users", 7]]
  ])("refuses 403 on put, get, search and list when the prefix is invalid: %s", async (_name, prefix) => {
    const { as } = await serve(await project(kind, { storeScope: "principal" }));
    const user = as("carol", prefix);
    for (const [method, route, body] of [
      ["PUT", ITEMS, put(["users", "carol"])], ["GET", itemUrl(["users", "carol"]), undefined],
      ["POST", SEARCH, { namespace_prefix: ["users"] }], ["POST", NAMESPACES, {}]
    ] as const) expect(await user(method, route, body)).toEqual(FORBIDDEN);
  }, 60_000);

  it("without storeScope behaves as before: a shared namespace and no ceiling required", async () => {
    const { as } = await serve(await project(kind, {}));
    const alice = as("alice"), bob = as("bob");
    expect((await alice("PUT", ITEMS, put(["shared"]))).status).toBe(200);
    expect((await bob("GET", itemUrl(["shared"]))).status).toBe(200);
  }, 60_000);

  it("applies the scope to the memories mount: a user with a prefix writes, one without is refused", async () => {
    const { as } = await serve(await project(kind, { storeScope: "principal" }),
      { omegaMemoryStore: new InMemoryMemoryStore({ tenancy: "multi-tenant" }) });
    const written = await as("alice", own("alice"))("POST", "/v1/memories", { text: "alice likes tea", user_id: "alice" });
    expect(written.status).toBe(200);
    expect(await as("dave")("POST", "/v1/memories", { text: "dave likes tea", user_id: "dave" })).toEqual(FORBIDDEN);
    expect((await as("alice", own("alice"))("POST", "/v1/memories/search", { query: "tea" })).status).toBe(200);
    expect(await as("dave")("POST", "/v1/memories/search", { query: "tea" })).toEqual(FORBIDDEN);
  }, 60_000);

  it("keeps one user's memories from another: bob cannot read, search or delete alice's", async () => {
    const { as } = await serve(await project(kind, { storeScope: "principal" }),
      { omegaMemoryStore: new InMemoryMemoryStore({ tenancy: "multi-tenant" }) });
    const alice = as("alice", own("alice")), bob = as("bob", own("bob"));
    const written = await alice("POST", "/v1/memories", { text: "alice likes tea", user_id: "alice" });
    expect(written.status).toBe(200);
    const id = encodeURIComponent(written.body.results[0].id as string);
    expect((await bob("GET", `/v1/memories/${id}`)).status).toBe(404);
    for (const query of [{ query: "tea" }, { query: "tea", user_id: "alice" }]) {
      const found = await bob("POST", "/v1/memories/search", query);
      expect(JSON.stringify(found.body)).not.toContain("alice likes tea");
    }
    expect((await bob("DELETE", `/v1/memories/${id}`)).status).toBe(404);
    const kept = await alice("GET", `/v1/memories/${id}`);
    expect(kept.status).toBe(200);
    expect(JSON.stringify(kept.body)).toContain("alice likes tea");
  }, 60_000);

  it("refuses the deployment token alone (no project-auth identity) on every store route, and writes nothing", async () => {
    // Under project auth the token is not a principal of its own: authenticate finds no user, so the request is a 401.
    const { server, as } = await serve(await project(kind, { storeScope: "principal" }));
    const call = async (method: string, route: string, body?: unknown) => {
      const response = await fetch(server.url + route, { method, headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as any };
    };
    for (const [method, route, body] of [
      ["PUT", ITEMS, put(["users", "alice"])], ["GET", itemUrl(["users", "alice"]), undefined], ["DELETE", itemUrl(["users", "alice"]), undefined],
      ["POST", SEARCH, { namespace_prefix: ["users"] }], ["POST", NAMESPACES, {}]
    ] as const) {
      const answer = await call(method, route, body);
      expect([answer.status, answer.body.error.code], `${method} ${route}`).toEqual([401, "unauthorized"]);
    }
    expect((await as("alice", own("alice"))("GET", itemUrl(["users", "alice"]))).status).toBe(404);
  }, 60_000);

  it("documents the ancestor rule: a prefix that is an ancestor of another user's prefix sees that user's items", async () => {
    // authenticate must issue disjoint prefixes such as ["users", sub]; storeScope does not refuse a nested one.
    const { as } = await serve(await project(kind, { storeScope: "principal" }));
    const bob = as("bob", own("bob")), admin = as("admin", ["users"]);
    expect((await bob("PUT", ITEMS, put(["users", "bob", "notes"]))).status).toBe(200);
    expect((await admin("GET", itemUrl(["users", "bob", "notes"]))).status).toBe(200);
    expect((await bob("GET", itemUrl(["users"]))).status).toBe(404);
  }, 60_000);

  it("matches namespaces segment by segment, case-sensitively, whatever the query encoding", async () => {
    const { as } = await serve(await project(kind, { storeScope: "principal" }));
    const alice = as("alice", own("alice")), bob = as("bob", own("bob"));
    expect((await alice("PUT", ITEMS, put(["users", "alice", "notes"]))).status).toBe(200);
    for (const namespace of [["USERS", "alice", "notes"], ["users", "Alice", "notes"], ["users", "bob/../alice", "notes"], ["users", "bob%2F..%2Falice", "notes"]]) {
      expect((await bob("GET", itemUrl(namespace))).status, JSON.stringify(namespace)).toBe(404);
      expect((await bob("PUT", ITEMS, put(namespace, "stolen"))).status, JSON.stringify(namespace)).toBe(404);
    }
    // Every byte of the namespace percent-encoded: alice still reaches her item, bob still does not.
    const encoded = (namespace: string[]) => `${ITEMS}?namespace=${[...Buffer.from(JSON.stringify(namespace))].map(byte => `%${byte.toString(16).padStart(2, "0")}`).join("")}&key=k`;
    expect((await alice("GET", encoded(["users", "alice", "notes"]))).status).toBe(200);
    expect((await bob("GET", encoded(["users", "alice", "notes"]))).status).toBe(404);
    expect((await alice("GET", itemUrl(["users", "Alice", "notes"]))).status).toBe(404);
  }, 60_000);
});

describe("storeScope with a native policy that owns a storePolicy", () => {
  it("fails startup with the fixed message when the export has storePolicy and the manifest has storeScope", async () => {
    const dir = await project("mjs", { storeScope: "principal" },
      MJS_AUTH(", storePolicy: ({ principal }) => ({ namespacePrefix: principal.attributes.storeNamespacePrefix })"));
    await expect(startAgentServer(options(dir))).rejects.toThrow(new RegExp(`^${ERROR}$`));
  }, 60_000);

  it("keeps an export storePolicy working when the manifest has no storeScope", async () => {
    const dir = await project("mjs", {},
      MJS_AUTH(", storePolicy: ({ principal }) => ({ namespacePrefix: principal.attributes.storeNamespacePrefix })"));
    const { as } = await serve(dir);
    const alice = as("alice", own("alice"));
    expect((await alice("PUT", ITEMS, put(["users", "alice"]))).status).toBe(200);
    expect((await alice("PUT", ITEMS, put(["users", "bob"]))).status).toBe(404);
  }, 60_000);
});

describe("manifest auth.storeScope", () => {
  const manifest = (auth: unknown) => parseStudioProjectManifest({ entries: [], auth });
  it("accepts { path, storeScope: 'principal' } and still accepts { path }", () => {
    expect(manifest({ path: "./auth.py:auth", storeScope: "principal" }).auth).toEqual({ path: "./auth.py:auth", storeScope: "principal" });
    expect(manifest({ path: "./auth.py:auth" }).auth).toEqual({ path: "./auth.py:auth" });
  });
  it.each([["a different value", { storeScope: "user" }], ["a boolean", { storeScope: true }], ["an extra key", { storeScope: "principal", extra: 1 }]])(
    "rejects %s", (_name, extra) => {
      expect(() => manifest({ path: "./auth.py:auth", ...extra })).toThrow(ERROR);
    });
});
