// Prompts through the real serve front, proxy, Studio worker and SQLite store, with a project policy that stamps a prompt's
// owner on the creating write and scopes every other prompt operation to it. Two owners each hold "greeting"; neither sees
// the other's, and an unscoped caller sees only unstamped prompts.
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-prompts-scope-auth-token-0000000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// Header identities are deterministic test credentials, not a production authentication example. `root` is unscoped; `nowrite`
// is refused on the prompts resource with the resource and action in the reason, so the table's rows can be read off the answers.
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' }),
    auth: { '*': request => {
      const user = request.principal.id;
      if (user === 'probe') return request.resource === 'prompts' ? { allow: false, status: 403, reason: 'probe-' + request.resource + '-' + request.action } : { allow: true };
      if (request.resource !== 'prompts' || user === 'root') return { allow: true };
      if (request.operationId === 'createPromptVersion') return { allow: true, metadata: { owner: user }, filter: { owner: user } };
      return { allow: true, filter: { owner: user } };
    } }
  };
`;

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "prompts-scope-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(dir, "omega.studio.json"), "utf8")) as Record<string, unknown>;
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = async (method: string, pathname: string, user: string, body?: unknown, extra: Record<string, string> = {}) => {
    const response = await fetch(server.url + pathname, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }), ...extra },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
    });
    const text = await response.text();
    return { status: response.status, text, json: (): any => JSON.parse(text) };
  };
  const push = (promptId: string, user: string, body: Record<string, unknown> = {}, extra: Record<string, string> = {}) =>
    call("POST", `/studio/v1/prompts/${promptId}/versions`, user, { name: "Greeting", role: "system", template: "Hello {{who}}", variables: [], ...body }, extra);
  return { call, push };
}

it("a scoped allow stamps the creating write, a request cannot set the stamp, and two owners each hold the same prompt id", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const forged = { "x-omega-thread-stamp": JSON.stringify({ owner: "mallory" }) };
  const a = await f.push("greeting", "alice", { template: "alice {{who}}" }, forged);
  const b = await f.push("greeting", "bob", { template: "bob {{who}}" });
  expect([a.status, b.status]).toEqual([201, 201]);
  expect((await f.call("GET", "/studio/v1/prompts/greeting/versions", "mallory")).status).toBe(404);
  const mine = (await f.call("GET", "/studio/v1/prompts/greeting/versions", "alice")).json().items;
  expect(mine.map((item: { template: string }) => item.template)).toEqual(["alice {{who}}"]);
  const theirs = (await f.call("GET", "/studio/v1/prompts/greeting/versions/latest", "bob")).json().version;
  expect(theirs.template).toBe("bob {{who}}");
  expect(theirs.authorId).toBe("user:bob");
});

it("lists, reads and tags only the caller's prompts; another owner's prompt answers as a missing one", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const a = (await f.push("a-only", "alice")).json().version;
  expect((await f.call("GET", "/studio/v1/prompts", "bob")).json().items).toEqual([]);
  for (const [method, route, body] of [["GET", "/studio/v1/prompts/a-only/versions"], ["GET", `/studio/v1/prompts/a-only/versions/${a.id}`], ["GET", "/studio/v1/prompts/a-only/tags/prod"],
    ["PUT", "/studio/v1/prompts/a-only/tags/prod", { versionId: a.id }], ["DELETE", "/studio/v1/prompts/a-only/tags/prod"]] as const) {
    const reply = await f.call(method, route, "bob", body);
    expect([method, route, reply.status, reply.json().error.code]).toEqual([method, route, 404, "prompt_not_found"]);
  }
  expect((await f.call("PUT", "/studio/v1/prompts/a-only/tags/prod", "alice", { versionId: a.id })).status).toBe(200);
  expect((await f.call("GET", "/studio/v1/prompts?tag=prod", "alice")).json().items).toHaveLength(1);
});

it("shows an unscoped caller with handlers only the unstamped prompts", { timeout: 60_000 }, async () => {
  const f = await fixture();
  await f.push("owned", "alice");
  await f.push("open", "root");
  const listed = (await f.call("GET", "/studio/v1/prompts", "root")).json().items.map((item: { promptId: string }) => item.promptId);
  expect(listed).toEqual(["open"]);
  expect((await f.call("GET", "/studio/v1/prompts/owned/versions", "root")).status).toBe(404);
});

it("asks the prompts resource and the action each operation is classified under", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const seen = async (method: string, route: string, body?: unknown) => (await f.call(method, route, "probe", body)).json().error?.message as string;
  expect(await seen("GET", "/studio/v1/prompts")).toContain("probe-prompts-search");
  expect(await seen("GET", "/studio/v1/prompts/x/versions")).toContain("probe-prompts-read");
  expect(await seen("GET", "/studio/v1/prompts/x/versions/latest")).toContain("probe-prompts-read");
  expect(await seen("GET", "/studio/v1/prompts/x/tags/prod")).toContain("probe-prompts-read");
  expect(await seen("POST", "/studio/v1/prompts/x/versions", { name: "n", role: "system", template: "t", variables: [] })).toContain("probe-prompts-create");
  expect(await seen("PUT", "/studio/v1/prompts/x/tags/prod", { versionId: "v" })).toContain("probe-prompts-update");
  expect(await seen("DELETE", "/studio/v1/prompts/x/tags/prod")).toContain("probe-prompts-delete");
});
