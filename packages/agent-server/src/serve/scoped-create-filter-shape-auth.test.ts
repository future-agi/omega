// The shape rule for a filter and a stamp on a stamping create, and an explicit `filter: undefined`.
// A filter or stamp that is not 1-8 printable-ASCII string entries without an `omega:` key is 403 and nothing is created;
// a filter that is explicitly undefined is absent (no scope), not malformed.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-scoped-create-shape-deployment-token-0";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const NINE = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, "v"]));
const POLICY = `
  const NINE = ${JSON.stringify(NINE)};
  const answers = {
    nonstring: { allow: true, filter: { owner: 7 }, metadata: { owner: 'x' } },
    nine: { allow: true, filter: NINE, metadata: NINE },
    omega: { allow: true, filter: { 'omega:stamped': 'x' }, metadata: { 'omega:stamped': 'x' } },
    badstamp: { allow: true, filter: { owner: 'x' }, metadata: { owner: 7 } },
    omegastamp: { allow: true, filter: { owner: 'x' }, metadata: { owner: 'x', 'omega:stamped': 'y' } },
    numvsstring: { allow: true, filter: { owner: 7 }, metadata: { owner: '7' } },
    undef: { allow: true, filter: undefined },
    undefstamp: { allow: true, filter: undefined, metadata: { owner: 'u' } }
  };
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: String(headers['x-fixture-user'] ?? 'nonstring') }),
    auth: { '*': ({ principal }) => answers[principal.id] ?? { allow: true } }
  };
`;

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "scoped-create-shape-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = (method: string, route: string, user: string, body?: unknown) => fetch(server.url + route, {
    method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000)
  });
  const threads = async () => {
    const store = await StudioDevStore.open({ location: storePath });
    try { return store.threads.list(); } finally { store.close(); }
  };
  return { call, threads };
}

describe("a malformed filter or stamp on createThread", () => {
  it.each(["nonstring", "nine", "omega", "badstamp", "omegastamp", "numvsstring"])("%s is 403 and creates nothing", async user => {
    const f = await fixture();
    const response = await f.call("POST", "/studio/v1/threads", user, {});
    expect(response.status, await response.text()).toBe(403);
    expect(await f.threads()).toEqual([]);
  }, 60_000);
});

describe("an explicit `filter: undefined`", () => {
  it("is no filter on a create: the thread is created", async () => {
    const f = await fixture();
    const response = await f.call("POST", "/studio/v1/threads", "undef", {});
    expect(response.status, await response.text()).toBe(201);
    expect((await f.threads()).length).toBe(1);
  }, 60_000);

  it("is no filter on a by-id read and on a list, and a stamp beside it is kept", async () => {
    const f = await fixture();
    const created = await f.call("POST", "/studio/v1/threads", "undefstamp", {});
    const text = await created.text();
    expect(created.status, text).toBe(201);
    const id = JSON.parse(text).id as string;
    expect((await f.call("GET", `/studio/v1/threads/${id}`, "undef")).status).toBe(200);
    expect((await f.call("GET", "/studio/v1/threads", "undef")).status).toBe(200);
    expect((await f.threads())[0]?.metadata).toMatchObject({ owner: "u" });
  }, 60_000);
});
