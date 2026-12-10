// Receipt chain verification under a scope-returning policy, through the real front, proxy, Studio worker and SQLite store.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { serveThreadScopeOf } from "./auth/actions.js";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const TOKEN = "synthetic-receipt-verify-scope-token-00000000000000000";

// Header identities are deterministic test credentials, not a production authentication example.
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' }),
    auth: { '*': request => {
      const user = request.principal.id;
      if (request.operationId === 'createThread') return { allow: true, metadata: { owner: user } };
      if (['listReceipts', 'verifyReceipts'].includes(request.operationId)) return user === 'plain' ? { allow: true } : { allow: true, filter: { owner: user } };
      return { allow: true };
    } }
  };
`;

async function fixture(withPolicy = true) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "receipt-verify-scope-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }],
    ...(withPolicy ? { auth: { path: "./auth.mjs:auth" } } : {})
  }));
  if (withPolicy) await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"),
    env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = (method: string, pathname: string, user: string | undefined, body?: unknown) => fetch(server.url + pathname, {
    method, headers: { authorization: `Bearer ${TOKEN}`, ...(user === undefined ? {} : { "x-fixture-user": user }),
      ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
  });
  // Two users' threads write receipts into the one chain that verification walks.
  for (const user of withPolicy ? ["alice", "bob"] : [undefined]) {
    const response = await call("POST", "/studio/v1/threads", user, { metadata: {} });
    expect(response.status).toBe(201);
  }
  return { call };
}

it("treats a filtered verifyReceipts allow as unscopable (null), and an unfiltered one as unscoped", () => {
  expect(serveThreadScopeOf("verifyReceipts", { allow: true, filter: { owner: "alice" } })).toBeNull();
  expect(serveThreadScopeOf("verifyReceipts", { allow: true })).toBeUndefined();
  expect(serveThreadScopeOf("listReceipts", { allow: true, filter: { owner: "alice" } })).toEqual({ owner: "alice" });
});

it("refuses whole-chain verification to a scoped caller before Studio, with no chain counts or receipt ids", async () => {
  const f = await fixture();
  const refused = await f.call("POST", "/studio/v1/receipts/verify", "alice");
  expect(refused.status).toBe(403);
  const text = await refused.text();
  for (const leak of ['"segments"', '"length"', '"break"', '"ok"']) expect(text).not.toContain(leak);
  // The caller's own receipts stay readable through the scoped list.
  const list = await f.call("GET", "/studio/v1/receipts", "alice");
  expect(list.status).toBe(200);
  expect((await list.json() as { receipts: unknown[] }).receipts.length).toBeGreaterThan(0);
}, 60_000);

it("keeps verification for unscoped policies and servers without an authorization handler", async () => {
  for (const [withPolicy, user] of [[true, "plain"], [false, undefined]] as const) {
    const f = await fixture(withPolicy);
    const verified = await f.call("POST", "/studio/v1/receipts/verify", user);
    expect(verified.status).toBe(200);
    expect(await verified.json()).toMatchObject({ ok: true });
  }
}, 90_000);
