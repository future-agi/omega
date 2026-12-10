// LangGraph's Command forms on the LangGraph-wire mount: `goto` as a Send (`{node, input}`, or `{node, arg}` as langgraph's own
// Send object reads) and `update` as `[key, value]` pairs, carried to Studio's resume as Studio's `{node, input}` and pairs; and a
// subgraph `checkpoint_ns` on update_state, carried as Studio's `checkpointNs`. Command.PARENT and a run checkpoint in a subgraph
// namespace are still refused. Unit checks on the translation, then the real front over a deterministic native workflow
// (input -> pre, input -> d, pre -> ask (waits) -> b, c; b, c, d -> post), loopback only.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { fromLangGraphRunBody, fromLangGraphStateCheckpoint, fromLangGraphStateUpdate, LangGraphRequestError } from "./mounts/langgraph/translate.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-command-forms-token-000000000000000000000000";
const at = "2026-01-01T00:00:00.000Z";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture(denied: readonly string[]) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "langgraph-command-forms-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "entries", "join.ts"), `
    import { createOmega, decisionStep, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, waitStep, workflowEdge } from "@omega/core";
    export const workflow = defineWorkflow({
      id: "join", name: "Join",
      steps: [inputStep("input"), decisionStep("pre"), decisionStep("d"), waitStep("ask", { resumeKey: "ask", config: { answerSchema: { type: "string" } } }),
        decisionStep("b"), decisionStep("c"), outputStep("post")],
      edges: [workflowEdge("input", "pre"), workflowEdge("input", "d"), workflowEdge("pre", "ask"), workflowEdge("ask", "b"), workflowEdge("ask", "c"),
        workflowEdge("b", "post"), workflowEdge("c", "post"), workflowEdge("d", "post")]
    });
    export const app = createOmega({ trace: new InMemoryTraceSink() });
  `);
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "join", kind: "workflow", module: "./entries/join.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), `
    export const denied = new Set(${JSON.stringify([...denied])});
    export const auth = {
      authenticate: () => ({ kind: 'user', id: 'alice' }),
      auth: { '*': request => denied.has(request.operationId) ? { allow: false, status: 404, reason: 'policy-reason' } : { allow: true } }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  seed.threads.create({ id: "thread-j", entryId: "join", name: "alice", metadata: {}, createdAt: at, updatedAt: at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const post = async (pathname: string, body: unknown) => {
    const response = await fetch(`${server.url}${pathname}`, { method: "POST", headers: { "content-type": "application/json", "x-api-key": TOKEN }, body: JSON.stringify(body) });
    return { status: response.status, text: await response.text() };
  };
  const get = async (pathname: string) => (await fetch(`${server.url}${pathname}`, { headers: { "x-api-key": TOKEN } })).json() as Promise<any>;
  const startWaiting = async () => {
    const started = await post("/studio/v1/threads/thread-j/runs", { input: { question: "go?" } });
    const run = JSON.parse(started.text) as { id: string; status: string };
    expect(run.status).toBe("waiting");
    return run;
  };
  return { post, get, startWaiting };
}

describe("Command forms on the LangGraph wire: the translation", () => {
  it("a goto Send in either form is carried as Studio's {node, input}", () => {
    expect(fromLangGraphRunBody({ assistant_id: "ask", command: { resume: 1, goto: { node: "side", input: { a: 1 } } } }, false).command)
      .toEqual({ resume: 1, goto: { node: "side", input: { a: 1 } } });
    expect(fromLangGraphRunBody({ assistant_id: "ask", command: { goto: [{ node: "side", arg: null }, "other"] } }, false).command)
      .toEqual({ goto: [{ node: "side", input: null }, "other"] });
  });

  it("an update as [key, value] pairs is carried as pairs", () => {
    expect(fromLangGraphRunBody({ assistant_id: "ask", command: { resume: 1, update: [["note", "x"], ["note", "y"]] } }, false).command)
      .toEqual({ resume: 1, update: [["note", "x"], ["note", "y"]] });
  });

  it("update_state with a subgraph checkpoint_ns is carried as Studio's checkpointNs", () => {
    expect(fromLangGraphStateUpdate({ values: { a: 1 }, checkpoint: { thread_id: "t", checkpoint_ns: "child:1", checkpoint_id: "c9" } }, "t"))
      .toEqual({ values: { a: 1 }, checkpointId: "c9", checkpointNs: "child:1" });
    expect(fromLangGraphStateUpdate({ values: { a: 1 }, checkpoint: { checkpoint_ns: "child:1" }, as_node: "inner" }, "t"))
      .toEqual({ values: { a: 1 }, asNode: "inner", checkpointNs: "child:1" });
  });

  it("guard: Command.PARENT, bad Send and pair shapes and a null-only resume are refused", () => {
    for (const command of [
      { graph: "__parent__", goto: "x" }, { resume: null }, { goto: { node: "", input: 1 } }, { goto: { node: "side" } },
      { goto: { node: "side", input: 1, arg: 1 } }, { goto: { node: "side", input: 1, extra: 1 } }, { goto: [{ node: 7, input: 1 }] },
      { update: [["note"]] }, { update: [["", 1]] }, { update: [[1, 2]] }, { update: [["a", 1], "b"] },
      { update: Array.from({ length: 101 }, (_, index) => [`k${index}`, index]) }
    ]) {
      expect(() => fromLangGraphRunBody({ assistant_id: "ask", command }, false), JSON.stringify(command)).toThrow(LangGraphRequestError);
    }
  });

  it("guard: a run checkpoint in a subgraph namespace, a checkpoint read in one and a checkpoint_map are refused", () => {
    expect(() => fromLangGraphRunBody({ assistant_id: "ask", checkpoint: { checkpoint_id: "c1", checkpoint_ns: "child:1" } }, false, "t")).toThrow(LangGraphRequestError);
    expect(() => fromLangGraphStateCheckpoint({ checkpoint: { checkpoint_id: "c1", checkpoint_ns: "child:1" } }, "t")).toThrow(LangGraphRequestError);
    for (const checkpoint of [{ checkpoint_ns: "child:1", checkpoint_map: { a: "b" } }, { checkpoint_ns: "child:1", extra: 1 }, { checkpoint_ns: 7 },
      { checkpoint_ns: "x".repeat(1025) }, { checkpoint_ns: "child:1", thread_id: "other" }]) {
      expect(() => fromLangGraphStateUpdate({ values: { a: 1 }, checkpoint }, "t"), JSON.stringify(checkpoint)).toThrow(LangGraphRequestError);
    }
    // A namespace write names its values: Studio writes a node's own output back only at the root.
    expect(() => fromLangGraphStateUpdate({ values: null, as_node: "inner", checkpoint: { checkpoint_ns: "child:1" } }, "t")).toThrow(LangGraphRequestError);
  });
});

describe("Command forms on the LangGraph wire: the real front", () => {
  // The mount answers a command on this native thread as Studio's resume of the waiting run answers it; a Send or pairs command is
  // carried to that resume as a named goto or an object update is, so it gets the same answer, not the wire's own 422.
  it("a Send goto is carried to the resume as a named goto is: the same answer", async () => {
    const f = await fixture([]);
    await f.startWaiting();
    const named = await f.post("/threads/thread-j/runs/wait", { assistant_id: "join", command: { resume: "yes", goto: "b" } });
    expect(named.status).not.toBe(422);
    for (const goto of [{ node: "b", input: { plan: "B" } }, { node: "b", arg: { plan: "B" } }, ["c", { node: "b", input: null }]]) {
      expect(await f.post("/threads/thread-j/runs/wait", { assistant_id: "join", command: { resume: "yes", goto } }), JSON.stringify(goto)).toEqual(named);
    }
  }, 90_000);

  it("an update as pairs is carried to the resume as an object update is: the same answer", async () => {
    const f = await fixture([]);
    await f.startWaiting();
    const object = await f.post("/threads/thread-j/runs/wait", { assistant_id: "join", command: { resume: "yes", update: { plan: "B" } } });
    expect(object.status).not.toBe(422);
    expect(await f.post("/threads/thread-j/runs/wait", { assistant_id: "join", command: { resume: "yes", update: [["plan", "B"], ["plan", "C"]] } })).toEqual(object);
  }, 90_000);

  it("without updateThreadState a Send or pairs command is refused as any update or goto is (403), and the run keeps waiting", async () => {
    const f = await fixture(["updateThreadState"]);
    const waiting = await f.startWaiting();
    const denied = await f.post("/threads/thread-j/runs", { assistant_id: "join", command: { resume: "yes", update: { plan: "B" } } });
    expect(denied.status).toBe(403);
    for (const command of [{ resume: "yes", goto: { node: "b", input: {} } }, { resume: "yes", update: [["plan", "B"]] }]) {
      expect(await f.post("/threads/thread-j/runs", { assistant_id: "join", command }), JSON.stringify(command)).toEqual(denied);
    }
    expect((await f.get(`/studio/v1/runs/${encodeURIComponent(waiting.id)}`)).status).toBe("waiting");
  }, 90_000);

  it("guard: Command.PARENT and a run checkpoint with a checkpoint_ns are still 422, and the run keeps waiting", async () => {
    const f = await fixture([]);
    const waiting = await f.startWaiting();
    const parent = await f.post("/threads/thread-j/runs/wait", { assistant_id: "join", command: { graph: "__parent__", goto: "b", resume: "yes" } });
    expect(parent).toEqual({ status: 422, text: JSON.stringify({ detail: "Invalid LangGraph request" }) });
    const namespaced = await f.post("/threads/thread-j/runs/wait", { assistant_id: "join", input: { question: "again" }, checkpoint: { checkpoint_id: "c1", checkpoint_ns: "child:1" } });
    expect(namespaced).toEqual({ status: 422, text: JSON.stringify({ detail: "Invalid LangGraph request" }) });
    expect((await f.get(`/studio/v1/runs/${encodeURIComponent(waiting.id)}`)).status).toBe("waiting");
  }, 90_000);
});
