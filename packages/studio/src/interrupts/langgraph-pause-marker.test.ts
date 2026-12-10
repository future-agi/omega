// Marked LangGraph pause frames (omega-bridge/1 `pauseMarker`) read by Studio. The bridge records the shape the process
// decided as the waiting checkpoint's `state.bridge.pause`; Studio reads that marker and never guesses from the value's
// shape, so an interrupt() whose own value looks like several interrupts or like a breakpoint is ONE wait. A marked
// interrupt that carries its id is keyed by it (`langgraph:id:<id>`, as one of several is), so the one left after a
// partial resume keeps its row; one without an id keeps the checkpoint key and the bare answer. A frame without a
// marker (an older process) is read exactly as before. Unit cases call the pure module; the HTTP cases are a
// deterministic omega-bridge/1 transport simulation (scripted frames), NOT an actual Python/LangGraph run.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentWorkflow, AgentWorkflowCheckpoint, AgentWorkflowStepResult, JsonObject, JsonValue } from "@omega/core";
import { BridgeClient, BridgeThreadStore, bridgeEntryKind, type BridgeDescribedEntry, type BridgeRunRequest } from "@omega/studio-adapter-bridge";
import { StudioClient, getInterrupt, listInterrupts, resolveInterrupt, resolveInterrupts } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { checkDecision } from "./decision.js";
import { langGraphPauses, langGraphPausesAt, langGraphResumeValue } from "./langgraph-pause.js";
import { interruptsOfRecord } from "./projection.js";

const LIST_VALUE = [{ id: "first", value: { question: "A?" } }, { id: "second", value: { question: "B?" } }];
const BREAKPOINT_VALUE = { breakpoint: "before", node: "finish" };
const workflow = { metadata: { studioAdapter: "bridge", bridgeFramework: "langgraph" } };
const waitingOf = (value: JsonValue) => ({ kind: "interrupt", value });

function at(value: JsonValue, pause?: JsonValue): { steps: AgentWorkflowStepResult[]; checkpoint: AgentWorkflowCheckpoint } {
  const step = { nodeId: "agent", kind: "agent", status: "waiting", superstep: 0, startedAt: "", endedAt: "", input: null,
    output: { waiting: waitingOf(value) }, waiting: waitingOf(value) } as unknown as AgentWorkflowStepResult;
  const bridge: JsonObject = { entryId: "graph", state: "native", revision: 0, ...(pause === undefined ? {} : { pause }) };
  const checkpoint: AgentWorkflowCheckpoint = { id: "cp", phase: "waiting", superstep: 0, createdAt: "", completedNodeIds: [],
    scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: ["agent"], state: { input: null, steps: [], bridge } };
  return { steps: [step], checkpoint };
}

describe("the pause marker decides what a LangGraph pause is", () => {
  it("a marked single interrupt is one wait keyed by its id, even when its value looks like a list or a breakpoint", () => {
    for (const value of [LIST_VALUE, BREAKPOINT_VALUE, "plain"] as JsonValue[]) {
      const pause = { kind: "interrupt", interrupts: [{ id: "i-1", value }] };
      const expected = [{ kind: "interrupt", key: "langgraph:id:i-1", id: "i-1", value }];
      expect(langGraphPauses(workflow, waitingOf(value), "cp", pause), JSON.stringify(value)).toEqual(expected);
      const { steps, checkpoint } = at(value, pause);
      expect(langGraphPausesAt(workflow, steps, checkpoint)?.pauses, JSON.stringify(value)).toEqual(expected);
    }
  });

  it("a marked single interrupt with an id resumes with a resume map of that id alone", () => {
    const { steps, checkpoint } = at(LIST_VALUE, { kind: "interrupt", interrupts: [{ id: "i-1", value: LIST_VALUE }] });
    expect(langGraphResumeValue(workflow, steps, checkpoint, { workflowResumes: { "langgraph:id:i-1": "yes" } }, ["langgraph:id:i-1"]))
      .toEqual({ __omega_command__: { resume_map: { "i-1": "yes" } } });
    expect(langGraphResumeValue(workflow, steps, checkpoint, { workflowResumes: { "langgraph:cp": "no" } }, ["langgraph:cp"])).toBeUndefined();
    expect(langGraphResumeValue(workflow, steps, checkpoint, { workflowResumes: { "langgraph:id:first": "no" } }, ["langgraph:id:first"])).toBeUndefined();
  });

  it("a marked single interrupt without an id is keyed by its checkpoint, id null, and resumes with the answer itself", () => {
    for (const item of [{ value: LIST_VALUE }, { id: null, value: LIST_VALUE }] as JsonValue[]) {
      const pause = { kind: "interrupt", interrupts: [item] };
      expect(langGraphPauses(workflow, waitingOf(LIST_VALUE), "cp", pause), JSON.stringify(item))
        .toEqual([{ kind: "interrupt", key: "langgraph:cp", id: null, value: LIST_VALUE }]);
      const { steps, checkpoint } = at(LIST_VALUE, pause);
      expect(langGraphResumeValue(workflow, steps, checkpoint, { workflowResumes: { "langgraph:cp": "yes" } }, ["langgraph:cp"])).toBe("yes");
    }
  });

  it("marked interrupts are one wait per id, keyed by id, answered with a resume map", () => {
    const interrupts = [{ id: "a", value: { branch: "left" } }, { id: "b", value: { branch: "right" } }];
    const pause = { kind: "interrupts", interrupts };
    expect(langGraphPauses(workflow, waitingOf(interrupts), "cp", pause)).toEqual([
      { kind: "interrupt", key: "langgraph:id:a", id: "a", value: { branch: "left" } },
      { kind: "interrupt", key: "langgraph:id:b", id: "b", value: { branch: "right" } }
    ]);
    const { steps, checkpoint } = at(interrupts, pause);
    expect(langGraphResumeValue(workflow, steps, checkpoint, { workflowResumes: { "langgraph:id:b": "only b" } }, ["langgraph:id:b"]))
      .toEqual({ __omega_command__: { resume_map: { b: "only b" } } });
    // Only the answers this resume carries are sent, never an earlier one left in the bag.
    expect(langGraphResumeValue(workflow, steps, checkpoint, { workflowResumes: { "langgraph:id:a": "old a", "langgraph:id:b": "b" } }, ["langgraph:id:b"]))
      .toEqual({ __omega_command__: { resume_map: { b: "b" } } });
  });

  it("the marker alone decides marked interrupts and a marked breakpoint, whatever the waiting value's shape", () => {
    const interrupts = [{ id: "a", value: { branch: "left" } }, { id: "b", value: { branch: "right" } }];
    expect(langGraphPauses(workflow, waitingOf("recorded value"), "cp", { kind: "interrupts", interrupts }).map((pause) => pause.key))
      .toEqual(["langgraph:id:a", "langgraph:id:b"]);
    expect(langGraphPauses(workflow, waitingOf({ other: true }), "cp", { kind: "breakpoint", breakpoint: "before", node: "tools" }))
      .toEqual([{ kind: "breakpoint", key: "langgraph:cp", when: "before", node: "tools", path: [], nodes: ["tools"] }]);
  });

  it("a marked breakpoint is a breakpoint pause", () => {
    const pause = { kind: "breakpoint", breakpoint: "after", node: "start" };
    const value = { breakpoint: "after", node: "start" };
    expect(langGraphPauses(workflow, waitingOf(value), "cp", pause)).toEqual([{ kind: "breakpoint", key: "langgraph:cp", when: "after", node: "start", path: [], nodes: ["start"] }]);
    const { steps, checkpoint } = at(value, pause);
    expect(langGraphPausesAt(workflow, steps, checkpoint)?.pauses).toEqual([{ kind: "breakpoint", key: "langgraph:cp", when: "after", node: "start", path: [], nodes: ["start"] }]);
  });

  it("an unmarked (legacy) frame keeps today's shape heuristic", () => {
    expect(langGraphPauses(workflow, waitingOf(LIST_VALUE), "cp")).toEqual([
      { kind: "interrupt", key: "langgraph:id:first", id: "first", value: { question: "A?" } },
      { kind: "interrupt", key: "langgraph:id:second", id: "second", value: { question: "B?" } }
    ]);
    expect(langGraphPauses(workflow, waitingOf(BREAKPOINT_VALUE), "cp")).toEqual([{ kind: "breakpoint", key: "langgraph:cp", when: "before", node: "finish", path: [], nodes: ["finish"] }]);
    const { steps, checkpoint } = at(LIST_VALUE);
    expect(langGraphPausesAt(workflow, steps, checkpoint)?.pauses.map((pause) => pause.key)).toEqual(["langgraph:id:first", "langgraph:id:second"]);
  });

  it("an unreadable marker is no pause at all (fail closed), never a guess from the value", () => {
    for (const pause of [null, "interrupt", { kind: "maybe" }, { kind: "interrupt", interrupts: [] },
      { kind: "interrupt", interrupts: [{ id: "a", value: 1 }, { id: "b", value: 2 }] }, { kind: "interrupts", interrupts: [{ id: "a", value: 1 }] },
      { kind: "interrupts", interrupts: [{ id: "a", value: 1 }, { id: "a", value: 2 }] }, { kind: "interrupts", interrupts: [{ id: "", value: 1 }, { id: "b", value: 2 }] },
      { kind: "interrupt", interrupts: [{ id: "", value: 1 }] }, { kind: "interrupt", interrupts: [{ id: 7, value: 1 }] },
      { kind: "interrupt", interrupts: [{ id: "a" }] }, { kind: "interrupt", interrupts: ["a"] },
      { kind: "interrupts", interrupts: [{ value: 1 }, { value: 2 }] },
      { kind: "breakpoint", breakpoint: "during", node: "x" }, { kind: "breakpoint", breakpoint: "before", node: "" }] as JsonValue[]) {
      expect(langGraphPauses(workflow, waitingOf(LIST_VALUE), "cp", pause), JSON.stringify(pause)).toEqual([]);
    }
  });
});

describe("an interrupt's response_schema is the Studio wait's answer schema", () => {
  const SCHEMA = { type: "object", properties: { approved: { type: "boolean" } }, required: ["approved"] } as JsonObject;
  const several = [{ id: "a", value: { branch: "left" } }, { id: "b", value: { branch: "right" } }];

  it("the pause carries the schema of its id only; a non-object schema means none and never fails the row", () => {
    const marker = { kind: "interrupts", interrupts: [{ ...several[0], responseSchema: SCHEMA }, { ...several[1], responseSchema: "nope" }] } as JsonValue;
    expect(langGraphPauses(workflow, waitingOf(several), "cp", marker)).toEqual([
      { kind: "interrupt", key: "langgraph:id:a", id: "a", value: several[0]!.value, responseSchema: SCHEMA },
      { kind: "interrupt", key: "langgraph:id:b", id: "b", value: several[1]!.value }
    ]);
  });

  function record(marker: JsonValue) {
    const { steps, checkpoint } = at(several, marker);
    return { id: "run", workflowId: "wf", status: "waiting", updatedAt: "", workflow: { ...workflow, nodes: [], edges: [] },
      run: { checkpoints: [checkpoint], steps, status: "waiting" } } as unknown as Parameters<typeof interruptsOfRecord>[0];
  }

  it("the Studio row's answerSchema equals the schema; null without one", () => {
    const rows = interruptsOfRecord(record({ kind: "interrupts", interrupts: [{ ...several[0], responseSchema: SCHEMA }, several[1]] } as JsonValue));
    expect(rows.map((row) => [row.key, row.answerSchema])).toEqual([["langgraph:id:a", SCHEMA], ["langgraph:id:b", null]]);
  });

  it("the host never refuses an answer native LangGraph would accept; null is still refused", () => {
    const [row] = interruptsOfRecord(record({ kind: "interrupts", interrupts: [{ ...several[0], responseSchema: SCHEMA }, several[1]] } as JsonValue));
    const ask = (answer: JsonValue | undefined) => () => checkDecision(row!, { decision: "answer", answer } as never, workflow);
    expect(ask({ approved: "not-a-boolean" })).not.toThrow();
    expect(ask("a bare string breaks the dict schema")).not.toThrow();
    expect(ask(null)).toThrow(/cannot resume an interrupt with null/);
  });
});

// The scripted bridge answers a marked frame only when the run asked for pauseMarker (as the Python adapter does).
const graph = {
  id: "graph", label: "Simulated LangGraph", framework: "langgraph", state: "native", streams: [], interrupts: true, requiredEnv: [],
  pauseMarker: "marked-pause-v1"
} as BridgeDescribedEntry;
const FRAMES: Record<string, { readonly pause: string; readonly value: unknown }> = {
  listShaped: { pause: "interrupt", value: [{ id: "i-1", value: LIST_VALUE }] },
  breakpointShaped: { pause: "interrupt", value: [{ id: "i-1", value: BREAKPOINT_VALUE }] },
  several: { pause: "interrupts", value: [{ id: "a", value: { question: "first?" } }, { id: "b", value: { question: "second?" } }] },
  breakpoint: { pause: "breakpoint", value: { breakpoint: "before", node: "tools" } }
};

const QUESTIONS: Record<string, JsonValue> = { a: { question: "first?" }, b: { question: "second?" } };
const sse = (event: string, data: unknown) => new Response(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`, { headers: { "content-type": "text/event-stream" } });
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serve() {
  const fixtures = fileURLToPath(new URL("../../../../.omega/langgraph-pause-marker", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, "fixture-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, ".omega", "bridge");
  await mkdir(dataRoot, { recursive: true });
  const requests: BridgeRunRequest[] = [];
  // "two": two interrupts wait; a resume map answers some, and the rest wait on (marked, ids always listed).
  let pending: string[] = [];
  const pausing = () => pending.length === 0 ? sse("final", { output: { done: true } })
    : sse("interrupt", { pause: pending.length === 1 ? "interrupt" : "interrupts", value: pending.map((id) => ({ id, value: QUESTIONS[id] })) });
  const bridge = new BridgeClient({ port: 1, token: "simulation-only" }, async (url, init) => {
    if (!url.endsWith("/omega-bridge/v1/runs") || init.method !== "POST") return Response.json({});
    const request = JSON.parse(String(init.body)) as BridgeRunRequest;
    requests.push(request);
    if (request.input === "two" && request.pauseMarker === true) {
      const command = isObject(request.resume) ? request.resume.__omega_command__ : undefined;
      const map = isObject(command) && isObject(command.resume_map) ? command.resume_map : undefined;
      if (request.resume === null) pending = ["a", "b"];
      else if (map !== undefined && Object.keys(map).every((id) => pending.includes(id))) pending = pending.filter((id) => !Object.hasOwn(map, id));
      else return sse("error", { message: "not a resume map of pending ids", code: "invalid_resume_command" });
      return pausing();
    }
    const frame = typeof request.input === "string" && request.resume === null ? FRAMES[request.input] : undefined;
    const [event, data] = frame !== undefined && request.pauseMarker === true
      ? ["interrupt", frame] : ["final", { output: { resumedWith: request.resume } }];
    return new Response(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  const body = bridgeEntryKind.load({ omegaBridgeEntry: true, entry: graph, client: bridge, threads: new BridgeThreadStore(dataRoot, graph.id),
    hidden: [], lastLine: () => "" });
  const devStore = await StudioDevStore.open({ location: path.join(root, ".omega", "studio.sqlite") });
  const server = await startStudioServer({ devStore, project: {
    root, name: "langgraph-pause-marker-simulation", source: "manifest", secretValues: [], entries: [
      { id: graph.id, kind: "bridge", label: graph.label, source: { module: "./omega.studio.json#bridge", export: graph.id }, body }
    ]
  } });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const waitingRun = async (input: string) => {
    const thread = await client.createThread({ entryId: graph.id });
    const run = await client.runOnThread(thread.id, { input });
    expect(run.status).toBe("waiting");
    return { run, rows: (await listInterrupts(client, { runId: run.id })).interrupts };
  };
  return { client, requests, waitingRun };
}

describe("a marked LangGraph pause answered from Studio (scripted bridge, real HTTP and SQLite)", () => {
  it("shows a single interrupt whose value looks like several interrupts as one wait, and the answer resumes it by its id", async () => {
    const { client, requests, waitingRun } = await serve();
    const { run, rows } = await waitingRun("listShaped");
    expect(requests[0]!.pauseMarker).toBe(true);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "wait", status: "pending", key: "langgraph:id:i-1", input: LIST_VALUE, breakpoint: null, decisions: ["answer"] });
    await resolveInterrupt(client, rows[0]!.id, { decision: "answer", answer: "yes" });
    expect(requests.at(-1)!.resume).toEqual({ __omega_command__: { resume_map: { "i-1": "yes" } } });
    expect((await client.getRun(run.id)).status).toBe("succeeded");
  });

  it("shows a single interrupt whose value looks like a breakpoint as one wait, not a breakpoint", async () => {
    const { client, requests, waitingRun } = await serve();
    const { rows } = await waitingRun("breakpointShaped");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "wait", key: "langgraph:id:i-1", input: BREAKPOINT_VALUE, breakpoint: null, decisions: ["answer"] });
    await resolveInterrupt(client, rows[0]!.id, { decision: "answer", answer: { ok: true } });
    expect(requests.at(-1)!.resume).toEqual({ __omega_command__: { resume_map: { "i-1": { ok: true } } } });
  });

  it("lists one row per marked interrupt id and answers them with one resume map", async () => {
    const { client, requests, waitingRun } = await serve();
    const { rows } = await waitingRun("several");
    expect(rows.map((row) => [row.kind, row.key, row.input])).toEqual([
      ["wait", "langgraph:id:a", { question: "first?" }], ["wait", "langgraph:id:b", { question: "second?" }]
    ]);
    await resolveInterrupts(client, { resolutions: [
      { interruptId: rows[0]!.id, decision: "answer", answer: "one" }, { interruptId: rows[1]!.id, decision: "answer", answer: "two" }
    ] });
    expect(requests.at(-1)!.resume).toEqual({ __omega_command__: { resume_map: { a: "one", b: "two" } } });
  });

  it("shows a marked breakpoint as a breakpoint row whose Continue resumes without an answer", async () => {
    const { client, waitingRun } = await serve();
    const { run, rows } = await waitingRun("breakpoint");
    expect(rows).toMatchObject([{ kind: "breakpoint", nodeId: "tools", input: null, decisions: ["continue"] }]);
    await resolveInterrupt(client, rows[0]!.id, { decision: "continue" });
    expect((await client.getRun(run.id)).status).toBe("succeeded");
  });

  it("keeps the one interrupt left after a partial resume on its row (same key), and answers it with its id alone", async () => {
    const { client, requests, waitingRun } = await serve();
    const { run, rows } = await waitingRun("two");
    expect(rows.map((row) => row.key)).toEqual(["langgraph:id:a", "langgraph:id:b"]);
    await resolveInterrupt(client, rows[0]!.id, { decision: "answer", answer: "one" });
    expect(requests.at(-1)!.resume).toEqual({ __omega_command__: { resume_map: { a: "one" } } });
    expect((await client.getRun(run.id)).status).toBe("waiting");
    const left = (await listInterrupts(client, { runId: run.id })).interrupts;
    expect(left.map((row) => [row.id, row.key, row.input])).toEqual([[rows[1]!.id, "langgraph:id:b", { question: "second?" }]]);
    const all = (await listInterrupts(client, { runId: run.id, status: "all" })).interrupts;
    expect(all.filter((row) => row.status === "withdrawn").map((row) => row.key)).not.toContain("langgraph:id:b");
    await resolveInterrupt(client, rows[1]!.id, { decision: "answer", answer: "two" });
    expect(requests.at(-1)!.resume).toEqual({ __omega_command__: { resume_map: { b: "two" } } });
    expect((await client.getRun(run.id)).status).toBe("succeeded");
    expect(await getInterrupt(client, rows[1]!.id)).toMatchObject({ status: "resolved", resolution: { answer: "two" } });
  });
});
