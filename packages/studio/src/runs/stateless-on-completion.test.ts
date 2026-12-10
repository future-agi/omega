// A stateless run's `onCompletion: "keep"` leaves the temporary thread (LangGraph on_completion): the run starts on a new
// thread, owned as createThread makes it, and its view carries the threadId, so the caller reads its state and history.
// "delete" and the default are today's stateless run: no thread. Real HTTP, runner and SQLite; function-model fixtures.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { StudioClient, withStudioToken, type StudioRunView } from "@omega/studio-protocol";
import { w5Project } from "../../e2e/run-protocol-project.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function serve() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "on-completion-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => store.close());
  const { project, gate } = w5Project(dir);
  const server = await startStudioServer({ project, devStore: store });
  cleanups.push(async () => { gate.open(); await server.close(); });
  const api = new StudioClient({ baseUrl: server.url, token: server.token });
  const post = (route: string, body: unknown) => fetch(server.url + route, withStudioToken(server.token, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000)
  }));
  return { api, post, gate };
}

const item = { entry: "nested", input: { note: "keep fixture" } };

describe("stateless runs and onCompletion", { timeout: 30_000 }, () => {
  it("keep: the run is on a new thread whose state and history show it", async () => {
    const f = await serve();
    f.gate.open();
    const response = await f.post("/studio/v1/runs", { ...item, onCompletion: "keep" });
    expect(response.status).toBe(200);
    const run = await response.json() as StudioRunView;
    expect(run.threadId).toEqual(expect.any(String));
    expect(await f.api.threadRuns(run.threadId!)).toMatchObject({ runs: [{ id: run.id }] });
    expect(await f.api.threadState(run.threadId!)).toMatchObject({ runId: run.id, state: expect.anything() });
    expect((await f.api.threadHistory(run.threadId!)).items.length).toBeGreaterThan(0);
    expect((await f.api.listThreads()).total).toBe(1);
  });

  it("delete and the default create no thread", async () => {
    const f = await serve();
    f.gate.open();
    for (const extra of [{ onCompletion: "delete" }, {}]) {
      const run = await (await f.post("/studio/v1/runs", { ...item, ...extra })).json() as StudioRunView;
      expect(run.threadId).toBeNull();
    }
    expect((await f.api.listThreads()).total).toBe(0);
  });

  it("a batch keeps a thread per item that asks, each its own", async () => {
    const f = await serve();
    f.gate.open();
    const body = await (await f.post("/studio/v1/runs/batch", { runs: [{ ...item, onCompletion: "keep" }, item, { ...item, onCompletion: "keep" }] })).json() as { runs: StudioRunView[] };
    const [first, second, third] = body.runs;
    expect(second!.threadId).toBeNull();
    expect(first!.threadId).toEqual(expect.any(String));
    expect(third!.threadId).toEqual(expect.any(String));
    expect(first!.threadId).not.toBe(third!.threadId);
    expect((await f.api.listThreads()).total).toBe(2);
  });

  it("the stream variant keeps its thread too", async () => {
    const f = await serve();
    f.gate.open();
    const response = await f.post("/studio/v1/runs/stream", { ...item, onCompletion: "keep" });
    expect(response.status).toBe(200);
    await response.text();
    expect((await f.api.listThreads()).total).toBe(1);
  });

  it("an unknown value is 400 and starts nothing", async () => {
    const f = await serve();
    const response = await f.post("/studio/v1/runs", { ...item, onCompletion: "archive" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_run" } });
    expect((await f.api.listRuns()).total).toBe(0);
  });

  it("a thread run takes no keep: its thread is its own", async () => {
    const f = await serve();
    const thread = await f.api.createThread({});
    const response = await f.post(`/studio/v1/threads/${thread.id}/runs`, { ...item, onCompletion: "keep" });
    expect(response.status).toBe(400);
  });
});
