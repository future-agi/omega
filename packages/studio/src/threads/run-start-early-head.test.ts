// A start that waits for its run answers when the run stops, and its status says how the run went. With the opt-in
// `Prefer: respond-early` it answers its response head as soon as the run has its id instead, so a client can report the
// run while it goes on (LangGraph's on_run_created reads these headers): `Location` and `Content-Location` name the run,
// `Studio-Thread-Id` names its thread (absent for a stateless run) and `studio-receipt-id` names the start's receipt. The
// body that follows is the run as it ended, or, when the run cannot be answered after the head, the error document
// `{ status, error: { code, message, details? } }` with the status the start would have answered without the opt-in.
// A background start (`Prefer: respond-async`) still answers once, with 202.
// Deterministic: a scripted function model that waits for the test to release it, and a run store whose first save
// fails on purpose; no external provider.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, InMemoryWorkflowRunStore, inputStep, OmegaRuntime, outputStep, ProviderRegistry,
  type AgentWorkflow, type WorkflowRunStore
} from "@omega/core";
import { functionModel, scriptedModel } from "@omega/core/testing";
import { StudioClient, withStudioToken } from "@omega/studio-protocol";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const EARLY = { prefer: "respond-early" };
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** A gate the run's model waits on: held when the test starts, released and held again by the test. */
function holder() {
  let open = () => undefined as void;
  let gate = new Promise<void>((resolve) => { open = resolve; });
  return {
    wait: () => gate,
    release: () => open(),
    hold: () => { gate = new Promise<void>((resolve) => { open = resolve; }); }
  };
}

function project(dir: string, held: ReturnType<typeof holder>): StudioProject {
  const model = functionModel({ id: "early-head-scripted-deterministic", respond: async () => { await held.wait(); return "done"; } });
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  const definition = defineWorkflow({
    id: "flow", name: "Flow",
    steps: [inputStep("input"), agentStep("reply", agent({ id: "replier", name: "Replier", model: model.id, instructions: "Reply.", memory: false })),
      outputStep("final")]
  });
  const entry: StudioProjectEntry = {
    id: "flow", kind: "workflow", label: "flow", source: { module: "./entries/flow.ts", export: "workflow" },
    body: { workflow: definition.workflow, agents: [], tools: [], fixture: { workflow: definition.workflow, app: app as never, definition: definition as never } }
  };
  return { name: "early-head-unit", root: dir, source: "manifest", secretValues: [], entries: [entry] };
}

async function start() {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-early-head-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const held = holder();
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project: project(dir, held), devStore });
  cleanups.push(async () => { held.release(); await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const post = (route: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${server.url}${route}`, withStudioToken(server.token, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body)
    }));
  const receipts = async () => (await (await fetch(`${server.url}/studio/v1/receipts`, withStudioToken(server.token))).json() as {
    receipts: Array<{ id: string; action: string; runId: string | null; detail: { status?: unknown } }>;
  }).receipts;
  return { client, server, post, receipts, held };
}

/** The response head, or "waiting" when the start has not answered within `ms`: the run is held. */
async function headWithin(response: Promise<Response>, ms = 1_500): Promise<Response | "waiting"> {
  return Promise.race([response, new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), ms))]);
}

const runIdOf = (response: Response): string => decodeURIComponent(response.headers.get("content-location")!.slice("/studio/v1/runs/".length));

describe("a start that waits for its run, without the opt-in", () => {
  it("answers only when the run stops: no early head, and the answer is the run as it ended with its length", async () => {
    const { post, held } = await start();
    const pending = post("/studio/v1/runs", { entry: "flow", input: "hi" });
    expect(await headWithin(pending, 750)).toBe("waiting");
    held.release();
    const response = await pending;
    expect(response.status).toBe(200);
    expect(response.headers.has("content-location")).toBe(false);
    expect(response.headers.has("studio-thread-id")).toBe(false);
    const text = await response.text();
    expect(Number(response.headers.get("content-length"))).toBe(Buffer.byteLength(text));
    const view = JSON.parse(text) as { id: string; status: string };
    expect(view.status).toBe("succeeded");
    expect(response.headers.get("location")).toBe(`/studio/v1/runs/${view.id}`);
  }, 30_000);

  it("a thread start without the opt-in also answers once, when the run stops", async () => {
    const { client, post, held } = await start();
    const thread = await client.createThread({ entryId: "flow" });
    const pending = post(`/studio/v1/threads/${thread.id}/runs`, { input: "hi" });
    expect(await headWithin(pending, 750)).toBe("waiting");
    held.release();
    const response = await pending;
    expect(response.headers.has("studio-thread-id")).toBe(false);
    expect(await response.json()).toMatchObject({ threadId: thread.id, status: "succeeded" });
  }, 30_000);
});

describe("a start that waits for its run, with Prefer: respond-early, while the run is held", () => {
  it("a stateless start answers its head with Location and Content-Location naming the run, no thread header, then the run as it ended", async () => {
    const { client, post, held } = await start();
    const head = await headWithin(post("/studio/v1/runs", { entry: "flow", input: "hi" }, EARLY));
    expect(head).not.toBe("waiting");
    const response = head as Response;
    expect(response.status).toBe(200);
    const location = response.headers.get("content-location");
    expect(location).toMatch(/^\/studio\/v1\/runs\/[^/]+$/);
    expect(response.headers.get("location")).toBe(location);
    expect(response.headers.has("studio-thread-id")).toBe(false);
    const runId = runIdOf(response);
    // The run in the header is the run that is going on now.
    expect((await client.getRun(runId)).status).toBe("running");
    held.release();
    expect(await response.json()).toMatchObject({ id: runId, status: "succeeded" });
  }, 30_000);

  it("a thread start also names its thread in Studio-Thread-Id", async () => {
    const { client, post, held } = await start();
    const thread = await client.createThread({ entryId: "flow" });
    const head = await headWithin(post(`/studio/v1/threads/${thread.id}/runs`, { input: "hi" }, EARLY));
    expect(head).not.toBe("waiting");
    const response = head as Response;
    expect(response.headers.get("studio-thread-id")).toBe(thread.id);
    held.release();
    expect(await response.json()).toMatchObject({ id: runIdOf(response), threadId: thread.id, status: "succeeded" });
  }, 30_000);

  it("a start that creates its thread (ifNotExists create) names it too", async () => {
    const { post, held } = await start();
    const head = await headWithin(post("/studio/v1/threads/fresh-thread/runs", { input: "hi", ifNotExists: "create" }, EARLY));
    expect(head).not.toBe("waiting");
    const response = head as Response;
    expect(response.headers.get("studio-thread-id")).toBe("fresh-thread");
    held.release();
    expect(await response.json()).toMatchObject({ threadId: "fresh-thread", status: "succeeded" });
  }, 30_000);

  it("the head names the start's receipt, and the receipt keeps the run's final status", async () => {
    const { post, receipts, held } = await start();
    const head = await headWithin(post("/studio/v1/runs", { entry: "flow", input: "hi" }, EARLY));
    expect(head).not.toBe("waiting");
    const response = head as Response;
    const receiptId = response.headers.get("studio-receipt-id");
    expect(receiptId).toBeTruthy();
    held.release();
    const view = await response.json() as { id: string; status: string };
    const listed = await receipts();
    const receipt = listed.find((item) => item.id === receiptId);
    expect(receipt).toMatchObject({ action: "run.start", runId: view.id, detail: { status: "succeeded" } });
    expect(listed.filter((item) => item.action === "run.start")).toHaveLength(1);
  }, 30_000);

  it("a rerun answers its head early too, names its receipt, and the receipt keeps the final status", async () => {
    const { post, receipts, held } = await start();
    held.release();
    const first = await (await post("/studio/v1/runs", { entry: "flow", input: "hi" })).json() as { id: string };
    held.hold();
    const head = await headWithin(post(`/studio/v1/runs/${encodeURIComponent(first.id)}/rerun`, {}, EARLY));
    expect(head).not.toBe("waiting");
    const response = head as Response;
    expect(response.status).toBe(200);
    const runId = runIdOf(response);
    const receiptId = response.headers.get("studio-receipt-id");
    expect(receiptId).toBeTruthy();
    held.release();
    expect(await response.json()).toMatchObject({ id: runId, status: "succeeded" });
    expect((await receipts()).find((item) => item.id === receiptId)).toMatchObject({ action: "run.replay", runId, detail: { status: "succeeded" } });
  }, 30_000);

  it("a rerun without the opt-in answers once, when the run stops: no early head, the body has its length", async () => {
    const { post, held } = await start();
    held.release();
    const first = await (await post("/studio/v1/runs", { entry: "flow", input: "hi" })).json() as { id: string };
    held.hold();
    const pending = post(`/studio/v1/runs/${encodeURIComponent(first.id)}/rerun`, {});
    expect(await headWithin(pending, 750)).toBe("waiting");
    held.release();
    const response = await pending;
    expect(response.status).toBe(200);
    expect(response.headers.has("content-location")).toBe(false);
    const text = await response.text();
    expect(Number(response.headers.get("content-length"))).toBe(Buffer.byteLength(text));
    expect(JSON.parse(text)).toMatchObject({ status: "succeeded" });
  }, 30_000);

  it("the body follows the head in the same response: JSON and one status", async () => {
    const { post, held } = await start();
    const head = await headWithin(post("/studio/v1/runs", { entry: "flow", input: "hi" }, EARLY));
    expect(head).not.toBe("waiting");
    const response = head as Response;
    held.release();
    expect(response.headers.get("content-type")).toContain("application/json");
    const text = await response.text();
    expect(() => JSON.parse(text)).not.toThrow();
    const length = response.headers.get("content-length");
    if (length !== null) expect(Number(length)).toBe(Buffer.byteLength(text));
  }, 30_000);
});

describe("a start that does not wait, or has nothing to wait for", () => {
  it("a background start still answers 202 with the run while it is held, also when it asks for respond-early as well", async () => {
    for (const prefer of ["respond-async", "respond-async, respond-early"]) {
      const { server, post, held } = await start();
      const head = await headWithin(post("/studio/v1/runs", { entry: "flow", input: "hi" }, { prefer }));
      expect(head).not.toBe("waiting");
      const response = head as Response;
      expect(response.status).toBe(202);
      const view = await response.json() as { id: string; status: string };
      expect(response.headers.get("location")).toBe(`/studio/v1/runs/${view.id}`);
      expect(response.headers.has("content-location")).toBe(false);
      expect(view.status).toBe("running");
      held.release();
      expect((await (await fetch(`${server.url}/studio/v1/runs/${view.id}/join`, withStudioToken(server.token))).json() as { status: string }).status).toBe("succeeded");
    }
  }, 30_000);

  it("a refused start with the opt-in answers its refusal as the one head: no run headers, the refusal's status and error body", async () => {
    const { post } = await start();
    const response = await post("/studio/v1/threads/nobody/runs", { input: "hi" }, EARLY);
    expect(response.status).toBe(404);
    expect(response.headers.has("content-location")).toBe(false);
    expect(response.headers.has("studio-thread-id")).toBe(false);
    expect(await response.json()).toMatchObject({ error: { code: "thread_not_found" } });
  }, 30_000);

  it("a keyed replay of a finished start answers once, as replayed, with the run it started", async () => {
    const { post, held } = await start();
    held.release();
    const key = { "idempotency-key": "early-head-replay-1", ...EARLY };
    const first = await post("/studio/v1/runs", { entry: "flow", input: "hi" }, key);
    const started = await first.json() as { id: string };
    const again = await post("/studio/v1/runs", { entry: "flow", input: "hi" }, key);
    expect(again.status).toBe(200);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect(await again.json()).toMatchObject({ id: started.id, status: "succeeded" });
  }, 30_000);
});

// The store rejects the run's final save, as a full disk would: the run's start is answered 500 without the opt-in
// (runs/attempt-failure.test.ts), after the run already has its id.
const echo: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "out",
  nodes: [{ id: "input", kind: "input" }, { id: "out", kind: "output", config: { inputFrom: "input" } }],
  edges: [{ id: "input-out", source: "input", target: "out" }]
};
function storeFailingFirstSave(): WorkflowRunStore {
  const base = new InMemoryWorkflowRunStore();
  let failures = 1;
  return {
    get: base.get.bind(base), list: base.list.bind(base), saveIf: base.saveIf.bind(base),
    save: async (input) => {
      if (failures > 0) { failures -= 1; throw new Error("disk full"); }
      return base.save(input);
    }
  };
}

describe("a failure after the early head", () => {
  async function failing() {
    const token = "studio_unit_test_token_00000000000000000000";
    const server = await startStudioServer({ token, store: storeFailingFirstSave(), fixture: { workflow: echo } });
    cleanups.push(() => server.close());
    return (headers: Record<string, string> = {}) => fetch(`${server.url}/studio/v1/runs`, withStudioToken(token, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ input: "hello" })
    }));
  }

  it("without the opt-in the start answers 500 with the error document, as before", async () => {
    const response = await (await failing())();
    expect(response.status).toBe(500);
    expect((await response.json() as { error: { message: string } }).error.message).toContain("disk full");
  }, 30_000);

  it("with the opt-in the head is 200 and names the run, and the body is the error document with the status it stands for", async () => {
    const response = await (await failing())(EARLY);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-location")).toMatch(/^\/studio\/v1\/runs\/[^/]+$/);
    const body = await response.json() as { status: unknown; error: { code: unknown; message: string } };
    expect(Object.keys(body).sort()).toEqual(["error", "status"]);
    expect(body.status).toBe(500);
    expect(typeof body.error.code).toBe("string");
    expect(body.error.message).toContain("disk full");
  }, 30_000);

  it("the failure document carries the code and status the same failure answers without the opt-in: run_failed, 500", async () => {
    const plain = await (await (await failing())()).json() as { error: { code: string } };
    const after = await (await (await failing())(EARLY)).json() as { status: number; error: { code: string } };
    expect(plain.error.code).toBe("run_failed");
    expect([after.status, after.error.code]).toEqual([500, plain.error.code]);
  }, 30_000);

  it("a bounded close while the run is held: the body is the worker_exited document with 503, under the 200 head", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-early-close-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const token = "studio_unit_test_token_00000000000000000000";
    let release = () => undefined as void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered = () => undefined as void;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    const model = scriptedModel({ id: "controlled-local", turns: [async () => { entered(); await gate; return "Late result"; }] });
    const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
    cleanups.push(() => { release(); devStore.close(); });
    const server = await startStudioServer({ token, devStore, fixture: {
      workflow: { id: "delayed", name: "Held model", nodes: [{ id: "answer", kind: "agent" as const, config: { agentId: "agent" } }], edges: [] },
      runnerOptions: { runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(model) }),
        agents: [{ id: "agent", name: "Agent", model: model.id, instructions: "Reply exactly", tools: [] }] }
    } });
    const pending = fetch(`${server.url}/studio/v1/runs`, withStudioToken(token, {
      method: "POST", headers: { "content-type": "application/json", ...EARLY }, body: JSON.stringify({ input: "hello" })
    }));
    await inside;
    const head = await headWithin(pending);
    expect(head).not.toBe("waiting");
    const response = head as Response;
    expect(response.status).toBe(200);
    await server.close();
    release();
    const body = await response.json() as { status: unknown; error: { code: unknown } };
    expect(body.status).toBe(503);
    expect(body.error.code).toBe("worker_exited");
  }, 30_000);
});
