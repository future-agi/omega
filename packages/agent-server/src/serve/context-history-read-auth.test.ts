// Ruling amendment (RSI-LANGGRAPH-CONTEXT-WITHOUT-SCHEMA): context and configurable a run started with are readable only
// by principals who can read that run. Real HTTP, persisted SQLite and a project authenticate hook that scopes threads by owner.
// A workflow entry records the metadata keys as the bridge path does; planted values are synthetic.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-context-history-deployment-token-0000";
const PLANTED = { context: "ctx-planted-c4e91a07", configurable: "cfg-planted-2b7d65f1" };
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "context-history-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), `
    export const auth = {
      authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] === 'bob' ? 'bob' : 'alice' }),
      auth: { '*': ({ principal }) => ({ allow: true, filter: { owner: principal.id } }) }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite");
  const at = "2026-01-01T00:00:00.000Z";
  const seed = await StudioDevStore.open({ location: storePath });
  seed.threads.create({ id: "thread-a", entryId: "greet", name: "alice", metadata: { owner: "alice" }, createdAt: at, updatedAt: at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath,
    env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = (method: string, route: string, user: string, body?: unknown) => fetch(server.url + route, {
    method, headers: { "x-fixture-user": user, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
  });
  const threadId = "thread-a";
  const run = await call("POST", `/studio/v1/threads/${threadId}/runs`, "alice",
    { input: "Ada", metadata: { context: { token: PLANTED.context }, configurable: { token: PLANTED.configurable } } });
  expect(run.status).toBe(200);
  return { call, threadId };
}

describe("context and configurable a run started with stay with the principals who can read the run", () => {
  it("guard: the owner's history echoes both, so the checks below can fail", async () => {
    const f = await fixture();
    const history = await f.call("GET", `/studio/v1/threads/${f.threadId}/history`, "alice");
    expect(history.status).toBe(200);
    const text = JSON.stringify(await history.json());
    expect(text).toContain(PLANTED.context); expect(text).toContain(PLANTED.configurable);
  }, 60_000);

  it("another principal reading the thread's history, posting a history query or probing a metadata filter gets nothing", async () => {
    const f = await fixture();
    const route = `/studio/v1/threads/${f.threadId}/history`;
    const answers: string[] = [];
    for (const [method, url, body] of [
      ["GET", route], ["POST", route, {}],
      ["POST", route, { metadata: { context: { token: PLANTED.context } } }],
      ["POST", route, { metadata: { configurable: { token: PLANTED.configurable } } }],
      ["GET", `${route}?metadata=${encodeURIComponent(JSON.stringify({ context: { token: PLANTED.context } }))}`]
    ] as Array<[string, string, unknown?]>) {
      const response = await f.call(method, url, "bob", body);
      expect(response.status, `${method} ${url}`).toBe(404);
      answers.push(await response.text());
    }
    for (const text of answers) for (const value of Object.values(PLANTED)) expect(text).not.toContain(value);
  }, 60_000);

  it("another principal's thread list and metadata-filter probe neither find the thread nor echo the values", async () => {
    const f = await fixture();
    const filter = encodeURIComponent(JSON.stringify({ context: { token: PLANTED.context } }));
    for (const route of ["/studio/v1/threads", `/studio/v1/threads?metadata=${filter}`]) {
      const response = await f.call("GET", route, "bob");
      const text = await response.text();
      expect(response.status, route).toBe(200);
      expect(text).not.toContain(f.threadId);
      for (const value of Object.values(PLANTED)) expect(text).not.toContain(value);
    }
    const count = await f.call("POST", "/studio/v1/threads/count", "bob", { metadata: { context: { token: PLANTED.context } } });
    expect((await count.json()).count).toBe(0);
  }, 60_000);
});
