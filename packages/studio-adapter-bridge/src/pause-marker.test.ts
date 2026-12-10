// Marked pause frames (omega-bridge/1 `pauseMarker`): the bridge asks an entry that declares interrupts to name the shape
// of its interrupt frame (`pause`: "interrupt" | "interrupts" | "breakpoint"), so an interrupt value is never mistaken for
// a multi-interrupt or breakpoint frame and a single pending interrupt keeps its id. The marker decides the shape; an
// unmarked frame from an older process maps exactly as before; an unknown or inconsistent marker is a protocol error.
// Studio's waiting value keeps today's shape; the decided shape is the waiting checkpoint's `bridge.pause`.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { OmegaWorkflowResumeOptions } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { bridgeEntryKind, startBridge, type BridgeSource, type BridgeStart } from "./kind.js";
import { BridgeProtocolError, parseDescription, parseFrame } from "./protocol.js";

const FAKE = fileURLToPath(new URL("../test/fake-bridge.mjs", import.meta.url));
const roots: string[] = [];
const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// A single interrupt whose own value looks like the multi-interrupt list, and one shaped like a breakpoint.
const LIST_VALUE = [{ id: "first", value: { question: "A?" } }, { id: "second", value: { question: "B?" } }];
const BREAKPOINT_VALUE = { breakpoint: "before", node: "finish" };

describe("parsing a marked interrupt frame", () => {
  it("a single interrupt keeps its id and its value, even one shaped like a multi-interrupt list or a breakpoint", () => {
    for (const value of [LIST_VALUE, BREAKPOINT_VALUE, "plain", null]) {
      expect(parseFrame("interrupt", { pause: "interrupt", value: [{ id: "i-1", value }] })).toEqual({
        kind: "interrupt", value, pause: { kind: "interrupt", interrupts: [{ id: "i-1", value }] }
      });
    }
  });

  it("several interrupts keep today's list value and each id", () => {
    const value = [{ id: "a", value: { branch: "left" } }, { id: "b", value: { branch: "right" } }];
    expect(parseFrame("interrupt", { pause: "interrupts", value })).toEqual({
      kind: "interrupt", value, pause: { kind: "interrupts", interrupts: value }
    });
  });

  it("a breakpoint keeps its {breakpoint, node} value", () => {
    expect(parseFrame("interrupt", { pause: "breakpoint", value: { breakpoint: "after", node: "start" } })).toEqual({
      kind: "interrupt", value: { breakpoint: "after", node: "start" }, pause: { kind: "breakpoint", breakpoint: "after", node: "start" }
    });
  });

  it("responseSchemas attach the declared JSON Schema to the entry of its id and only that entry", () => {
    const value = [{ id: "a", value: { branch: "left" } }, { id: "b", value: { branch: "right" } }];
    const schema = { type: "string", $defs: { x: { anyOf: [{ type: "null" }] } } };
    expect(parseFrame("interrupt", { pause: "interrupts", value, responseSchemas: { a: schema } })).toEqual({
      kind: "interrupt", value, pause: { kind: "interrupts", interrupts: [{ ...value[0], responseSchema: schema }, value[1]] }
    });
    expect(parseFrame("interrupt", { pause: "interrupt", value: [{ id: "a", value: 1 }], responseSchemas: {} })).toEqual({
      kind: "interrupt", value: 1, pause: { kind: "interrupt", interrupts: [{ id: "a", value: 1 }] }
    });
  });

  it("refuses responseSchemas with an unknown id, a non-object schema or map, or on a breakpoint frame", () => {
    const value = [{ id: "a", value: 1 }];
    for (const responseSchemas of [{ zzz: { type: "string" } }, { a: "string" }, { a: [] }, { a: null }, [], "x", null]) {
      expect(() => parseFrame("interrupt", { pause: "interrupt", value, responseSchemas }), JSON.stringify(responseSchemas)).toThrow(BridgeProtocolError);
    }
    expect(() => parseFrame("interrupt", { pause: "breakpoint", value: { breakpoint: "after", node: "start" }, responseSchemas: {} })).toThrow(BridgeProtocolError);
    expect(() => parseFrame("interrupt", { pause: "interrupt", value: [{ id: "a", value: 1, extra: true }] })).toThrow(BridgeProtocolError);
  });

  it("an unmarked frame from an older process maps exactly as today", () => {
    expect(parseFrame("interrupt", { value: LIST_VALUE })).toEqual({ kind: "interrupt", value: LIST_VALUE });
    expect(parseFrame("interrupt", { value: BREAKPOINT_VALUE })).toEqual({ kind: "interrupt", value: BREAKPOINT_VALUE });
  });

  it("refuses an unknown marker or a frame that does not match its marker (fail closed, never a guess)", () => {
    const bad: unknown[] = [
      { pause: "interrupted", value: [{ id: "a", value: 1 }] },
      { pause: null, value: 1 },
      { pause: 1, value: 1 },
      { pause: "interrupt", value: { id: "a", value: 1 } },
      { pause: "interrupt", value: [] },
      { pause: "interrupt", value: [{ id: "a", value: 1 }, { id: "b", value: 2 }] },
      { pause: "interrupt", value: [{ id: "", value: 1 }] },
      { pause: "interrupt", value: [{ value: 1 }] },
      { pause: "interrupt", value: [{ id: "a" }] },
      { pause: "interrupt", value: [{ id: "a", value: 1, extra: true }] },
      { pause: "interrupts", value: [{ id: "a", value: 1 }] },
      { pause: "interrupts", value: [{ id: "a", value: 1 }, { id: "a", value: 2 }] },
      { pause: "breakpoint", value: { breakpoint: "during", node: "x" } },
      { pause: "breakpoint", value: { breakpoint: "before", node: "" } },
      { pause: "breakpoint", value: { breakpoint: "before", node: "x", extra: 1 } },
      { pause: "breakpoint", value: [{ id: "a", value: 1 }] }
    ];
    for (const body of bad) expect(() => parseFrame("interrupt", body), JSON.stringify(body)).toThrow(BridgeProtocolError);
  });
});

describe("the described pauseMarker capability", () => {
  const describe1 = (extra: object) => parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: null },
    entries: [{ id: "graph", framework: "langgraph", state: "native", interrupts: true, ...extra }] }).entries[0]!;

  it("keeps exactly marked-pause-v1, leaves it absent when not described and refuses any other value", () => {
    expect(describe1({ pauseMarker: "marked-pause-v1" }).pauseMarker).toBe("marked-pause-v1");
    expect(Object.hasOwn(describe1({}), "pauseMarker")).toBe(false);
    for (const value of [true, "marked-pause-v2", null, 1]) {
      expect(() => describe1({ pauseMarker: value }), JSON.stringify(value)).toThrow(BridgeProtocolError);
    }
  });
});

describe("the described commandInput capability", () => {
  const describe1 = (extra: object) => parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: null },
    entries: [{ id: "graph", framework: "langgraph", state: "native", interrupts: true, ...extra }] }).entries[0]!;

  it("keeps exactly send-pairs-v1 and drops any other value, as if not described", () => {
    expect(describe1({ commandInput: "send-pairs-v1" }).commandInput).toBe("send-pairs-v1");
    for (const extra of [{}, { commandInput: "send-pairs-v2" }, { commandInput: true }, { commandInput: null }, { commandInput: 1 }]) {
      expect(Object.hasOwn(describe1(extra), "commandInput"), JSON.stringify(extra)).toBe(false);
    }
  });
});

async function start(entries: readonly object[]): Promise<{ dataRoot: string; started: BridgeStart }> {
  const root = mkdtempSync(path.join(tmpdir(), "bridge-pause-"));
  roots.push(root);
  const dataRoot = path.join(root, ".omega", "bridge");
  const source: BridgeSource = { id: "bridge", module: "./omega.studio.json#bridge", argv: [process.execPath, FAKE, "--mode", "serve", "--entries", JSON.stringify(entries)], cwd: root, env: [] };
  const started = await startBridge({ source, root, dataRoot, timeoutMs: 20_000, output: () => undefined, environment: { PATH: process.env.PATH ?? "/usr/bin" } });
  if (started.ok) stops.push(() => started.process.stop());
  return { dataRoot, started };
}

function appOf(started: BridgeStart, id: string) {
  if (!started.ok) throw new Error("the bridge did not start");
  const body = bridgeEntryKind.load(started.values.find((item) => item.entry.id === id)!);
  return { body, app: body.fixture.app };
}

const asked = (dataRoot: string) => {
  const file = path.join(dataRoot, "process", "pause-marker.json");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as unknown) : [];
};

describe("a run against a process", () => {
  const ENTRIES = [{ id: "graph", state: "native", interrupts: true, pauseMarker: "marked-pause-v1" }, { id: "plain", state: "replay" }];

  it("asks an entry with interrupts for marked frames; the waiting value keeps today's shape and the checkpoint keeps the decided one", async () => {
    const { started, dataRoot } = await start(ENTRIES);
    const { app, body } = appOf(started, "graph");
    const frame = { pause: "interrupt", value: [{ id: "i-1", value: LIST_VALUE }] };
    const waiting = await app.runWorkflow(body.workflow, { interruptFrame: frame } as never, { sessionId: "t" });
    expect(waiting.status).toBe("waiting");
    expect(waiting.output).toEqual({ waiting: { kind: "interrupt", value: LIST_VALUE } });
    expect(waiting.checkpoints.at(-1)!.state.bridge).toMatchObject({ pause: { kind: "interrupt", interrupts: [{ id: "i-1", value: LIST_VALUE }] } });
    expect(asked(dataRoot)).toEqual([{ entryId: "graph", pauseMarker: true }]);
  });

  it("the interrupt still pending after a partial answer keeps the id it had before (one inbox row per interrupt id)", async () => {
    const { started } = await start(ENTRIES);
    const { app, body } = appOf(started, "graph");
    const both = [{ id: "a", value: { branch: "left" } }, { id: "b", value: { branch: "right" } }];
    const first = await app.runWorkflow(body.workflow, { interruptFrame: { pause: "interrupts", value: both } } as never, { sessionId: "t" });
    const before = first.checkpoints.at(-1)!.state.bridge as { pause: { interrupts: { id: string }[] } };
    expect(before.pause.interrupts.map((item) => item.id)).toEqual(["a", "b"]);
    const answer = { interruptFrame: { pause: "interrupt", value: [both[1]] } };
    const from = { checkpoint: first.checkpoints.at(-1)!, previousSteps: first.steps, previousCheckpoints: first.checkpoints, sessionId: "t" } as OmegaWorkflowResumeOptions;
    const second = await app.resumeWorkflow(body.workflow, answer as never, from);
    expect(second.status).toBe("waiting");
    expect(second.output).toEqual({ waiting: { kind: "interrupt", value: { branch: "right" } } });
    const after = second.checkpoints.at(-1)!.state.bridge as { pause: { kind: string; interrupts: { id: string }[] } };
    expect(after.pause).toEqual({ kind: "interrupt", interrupts: [both[1]] });
    expect(after.pause.interrupts[0]!.id).toBe(before.pause.interrupts[1]!.id);
  });

  it("an unmarked frame keeps today's waiting checkpoint (no pause); an entry without interrupts is not asked", async () => {
    const { started, dataRoot } = await start(ENTRIES);
    const graph = appOf(started, "graph");
    const unmarked = await graph.app.runWorkflow(graph.body.workflow, { interruptFrame: { value: BREAKPOINT_VALUE } } as never, { sessionId: "t" });
    expect(unmarked.output).toEqual({ waiting: { kind: "interrupt", value: BREAKPOINT_VALUE } });
    expect(Object.hasOwn(unmarked.checkpoints.at(-1)!.state.bridge as object, "pause")).toBe(false);
    const plain = appOf(started, "plain");
    await plain.app.runWorkflow(plain.body.workflow, "hello", { sessionId: "u" });
    expect(asked(dataRoot)).toEqual([{ entryId: "graph", pauseMarker: true }]);
  });

  it("a checkpoint replay of an entry with interrupts asks for marked frames too; one without interrupts is not asked", async () => {
    const replayed = (dataRoot: string) => readFileSync(path.join(dataRoot, "process", "replay.json"), "utf8").trim().split("\n")
      .map((line) => (JSON.parse(line) as { body: Record<string, unknown> }).body);
    const { started, dataRoot } = await start([
      { id: "graph", state: "native", interrupts: true, checkpointReplay: "idle-root-sdk-v1", pauseMarker: "marked-pause-v1" },
      { id: "quiet", state: "native", checkpointReplay: "idle-root-sdk-v1" }
    ]);
    for (const id of ["graph", "quiet"]) {
      const { app, body } = appOf(started, id);
      const first = await app.runWorkflow(body.workflow, "go", { sessionId: `r-${id}` });
      const checkpoint = first.checkpoints.find((item) => item.phase === "after_superstep")!;
      const from = { checkpoint, previousSteps: first.steps, previousCheckpoints: first.checkpoints, sessionId: `r-${id}` } as OmegaWorkflowResumeOptions;
      await app.resumeWorkflow(body.workflow, null as never, from).catch(() => undefined);
    }
    const bodies = replayed(dataRoot);
    expect(bodies.map((item) => [item.entryId, item.pauseMarker ?? null])).toEqual([["graph", true], ["quiet", null]]);
  });

  it("an older process that does not describe pauseMarker is never sent the key: its run is unmarked and its replay is accepted", async () => {
    // Like checkpointIdentity on checkpointReplay: interrupts alone do not opt in; an older bootstrap's strict replay key
    // set answers 400 to a key it does not know (the fake answers so too).
    const { started, dataRoot } = await start([{ id: "older", state: "native", interrupts: true, checkpointReplay: "idle-root-sdk-v1" }]);
    const { app, body } = appOf(started, "older");
    const waiting = await app.runWorkflow(body.workflow, { interruptFrame: { value: LIST_VALUE } } as never, { sessionId: "o" });
    expect(waiting.status).toBe("waiting");
    expect(Object.hasOwn(waiting.checkpoints.at(-1)!.state.bridge as object, "pause")).toBe(false);
    const first = await app.runWorkflow(body.workflow, "go", { sessionId: "o2" });
    const checkpoint = first.checkpoints.find((item) => item.phase === "after_superstep")!;
    const from = { checkpoint, previousSteps: first.steps, previousCheckpoints: first.checkpoints, sessionId: "o2" } as OmegaWorkflowResumeOptions;
    const replayed = await app.resumeWorkflow(body.workflow, null as never, from);
    expect(asked(dataRoot)).toEqual([]);
    const bodies = readFileSync(path.join(dataRoot, "process", "replay.json"), "utf8").trim().split("\n")
      .map((line) => (JSON.parse(line) as { body: Record<string, unknown> }).body);
    expect(bodies.map((item) => Object.hasOwn(item, "pauseMarker"))).toEqual([false]);
    expect(replayed.status, JSON.stringify(replayed.output)).toBe("succeeded");
    expect(replayed.output).toBe("done");
  });

  it("a process that describes pauseMarker gets it on runs and on replays, and its replay is accepted", async () => {
    const { started, dataRoot } = await start([
      { id: "graph", state: "native", interrupts: true, checkpointReplay: "idle-root-sdk-v1", pauseMarker: "marked-pause-v1" }
    ]);
    const { app, body } = appOf(started, "graph");
    const first = await app.runWorkflow(body.workflow, "go", { sessionId: "m" });
    const checkpoint = first.checkpoints.find((item) => item.phase === "after_superstep")!;
    const from = { checkpoint, previousSteps: first.steps, previousCheckpoints: first.checkpoints, sessionId: "m" } as OmegaWorkflowResumeOptions;
    const replayed = await app.resumeWorkflow(body.workflow, null as never, from);
    expect(asked(dataRoot)).toEqual([{ entryId: "graph", pauseMarker: true }]);
    const bodies = readFileSync(path.join(dataRoot, "process", "replay.json"), "utf8").trim().split("\n")
      .map((line) => (JSON.parse(line) as { body: Record<string, unknown> }).body);
    expect(bodies.map((item) => item.pauseMarker)).toEqual([true]);
    expect(replayed.status, JSON.stringify(replayed.output)).toBe("succeeded");
  });

  it("an unknown marker fails the run as a broken protocol, not a guessed wait", async () => {
    const { started } = await start(ENTRIES);
    const { app, body } = appOf(started, "graph");
    const failed = await app.runWorkflow(body.workflow, { interruptFrame: { pause: "maybe", value: 1 } } as never, { sessionId: "t" });
    expect(failed.status).toBe("failed");
    expect(JSON.stringify(failed.output)).toContain("broke omega-bridge/1");
  });
});
