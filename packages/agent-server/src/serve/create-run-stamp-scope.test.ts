// K3f (fi-security ACK on fa219cfc): a handler's allow `metadata` on a stateless createRun / createRunStream stamps only the kept-pause
// thread of that run, through the same allow-only, bounded own-field path as createThread / copyThread. Real front, proxy, Studio, SQLite.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it } from "vitest";
import { serveThreadStampOf, type ServeAuthDecision } from "./auth/actions.js";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const TOKEN = "synthetic-createrun-stamp-deployment-token-00000000";
const STAMPED = "omega:stamped";

describe("K3F-SAME-CAPS: serveThreadStampOf applies one bounded own-field rule to every stamping operation", () => {
  const nine = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, "v"]));
  const eight = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`k${i}`, "v"]));
  const stampingOperations = ["createThread", "copyThread", "createRun", "createRunStream"];
  it("the same decision gives the same stamp, or the same null, on all four", () => {
    const decisions: Array<[string, ServeAuthDecision, unknown]> = [
      ["8 string keys", { allow: true, metadata: eight }, eight],
      ["9 keys", { allow: true, metadata: nine }, null],
      ["a non-string value", { allow: true, metadata: { owner: 5 } as never }, null],
      ["an array", { allow: true, metadata: ["x"] as never }, null],
      ["no metadata", { allow: true }, undefined],
      ["inherited metadata only", { allow: true, ...Object.create({ metadata: { owner: "x" } }) }, undefined],
      ["a refusal", { allow: false, status: 403, reason: "no" }, undefined]
    ];
    for (const [name, decision, expected] of decisions) for (const operation of stampingOperations) {
      expect(serveThreadStampOf(operation, decision), `${operation}: ${name}`).toEqual(expected);
    }
  });
  it("K3F-THREAD-RUN-NOT-STAMPED: no operation that names a thread, and no read or filter operation, takes a stamp", () => {
    const decision: ServeAuthDecision = { allow: true, metadata: { owner: "mallory" } };
    for (const operation of ["createThreadRun", "createThreadRunStream", "rerunRun", "resumeRun", "continueRun", "forkRun", "updateThread", "updateThreadState",
      "getThread", "listThreads", "deleteThread", "createRunBatch", "joinRun"]) {
      expect(serveThreadStampOf(operation, decision), operation).toBeUndefined();
    }
  });
});

// The policy stamps owners on createThread, returns scripted metadata on every run create, and requires the owner elsewhere.
const POLICY = `
  const nine = Object.fromEntries(Array.from({ length: 9 }, (_, i) => ['k' + i, 'v']));
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' }),
    auth: { '*': request => {
      const user = request.principal.id;
      if (request.operationId === 'createThread') return { allow: true, metadata: { owner: user } };
      if (['createRun', 'createRunStream', 'createThreadRun', 'createThreadRunStream'].includes(request.operationId)) {
        if (user === 'huge') return { allow: true, metadata: nine };
        if (user === 'bad') return { allow: true, metadata: { owner: 5 } };
        if (user === 'plain') return { allow: true };
        if (request.operationId.startsWith('createThread')) {
          const context = request.resourceContext;
          if (!context || context.kind === 'unsupported' || !(context.state === 'found' || context.state === 'linked') || context.metadata.owner !== user) return { allow: false, status: 403, reason: 'Ownership required' };
        }
        return { allow: true, metadata: { owner: 'mallory', note: 'x' } };
      }
      return { allow: true };
    } }
  };
`;

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "createrun-stamp-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = (method: string, pathname: string, user: string, body?: unknown) => fetch(server.url + pathname, {
    method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const threads = async () => {
    const store = await StudioDevStore.open({ location: storePath });
    try { return store.threads.list().map(thread => JSON.stringify(thread)).sort(); } finally { store.close(); }
  };
  const stored = async (id: string) => {
    const store = await StudioDevStore.open({ location: storePath });
    try { return store.threads.get(id)?.metadata; } finally { store.close(); }
  };
  return { call, threads, stored };
}
const input = { name: "Ada" };

describe("K3F over HTTP", () => {
  it("K3F-THREAD-RUN-NOT-STAMPED: a thread run (plain and stream) whose handler returns metadata, even invalid metadata, leaves the thread's stored stamp unchanged", async () => {
    const f = await fixture();
    for (const user of ["alice", "huge", "bad"]) {
      const { id } = await (await f.call("POST", "/studio/v1/threads", user, { metadata: {} })).json() as { id: string };
      const stamp = { owner: user, [STAMPED]: ["owner"] };
      expect(await f.stored(id)).toEqual(stamp);
      for (const route of ["runs", "runs/stream"]) {
        // huge and bad are never read as a stamp here: the thread run asks no stamp of the decision, so the run is an ordinary run.
        const response = await f.call("POST", `/studio/v1/threads/${id}/${route}`, user === "alice" ? "alice" : "plain", { input });
        if (user === "alice") expect(response.status, `${user} ${route}`).toBe(200);
        await response.text();
        expect(await f.stored(id), `${user} ${route}`).toEqual(stamp);
      }
    }
  }, 90_000);

  it("K3F-THREAD-RUN-NOT-STAMPED (invalid metadata): a thread run decision with 9 keys or a non-string value is not refused as a stamp", async () => {
    const f = await fixture();
    // The owner-checked branch returns scripted metadata only for the thread's owner; 'huge'/'bad' own their threads and run on them.
    for (const user of ["huge", "bad"]) {
      const { id } = await (await f.call("POST", "/studio/v1/threads", user, { metadata: {} })).json() as { id: string };
      const before = await f.stored(id);
      const response = await f.call("POST", `/studio/v1/threads/${id}/runs`, user, { input });
      // A createRun decision of these users is refused (see the next test); a createThreadRun decision does not read metadata at all.
      expect(response.status, user).not.toBe(500);
      await response.text();
      expect(await f.stored(id), user).toEqual(before);
    }
  }, 90_000);

  it("K3F-STAMP-ONLY-KEPT-PAUSE: a stateless createRun with handler metadata on a non-pausing entry creates no thread and changes no thread row", async () => {
    const f = await fixture();
    const { id } = await (await f.call("POST", "/studio/v1/threads", "alice", { metadata: {} })).json() as { id: string };
    const before = await f.threads();
    for (const route of ["runs", "runs/stream"]) {
      const response = await f.call("POST", `/studio/v1/${route}`, "alice", { input });
      expect(response.status, route).toBe(200);
      await response.text();
    }
    expect(await f.threads(), "no thread added, none changed").toEqual(before);
    expect(await f.stored(id)).toEqual({ owner: "alice", [STAMPED]: ["owner"] });
  }, 90_000);

  it("K3F-SAME-CAPS: a stateless createRun / createRunStream with 9 keys or a non-string metadata value is refused 403 before any run or thread exists", async () => {
    const f = await fixture();
    const before = await f.threads();
    for (const route of ["runs", "runs/stream"]) for (const user of ["huge", "bad"]) {
      const refused = await f.call("POST", `/studio/v1/${route}`, user, { input });
      expect(refused.status, `${route} ${user}`).toBe(403);
      expect(await refused.text()).not.toContain("owner");
    }
    expect(await f.threads()).toEqual(before);
    const runs = await (await f.call("GET", "/studio/v1/runs", "alice")).json() as { runs?: unknown[] } | unknown[];
    expect(Array.isArray(runs) ? runs : runs.runs ?? []).toEqual([]);
  }, 90_000);
});
