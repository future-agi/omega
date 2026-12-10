// A state-edit-only entry (a graph with compile-time interrupts) is asked for checkpoint identity so an edit can be pinned, but it
// does not describe checkpointReplay: executeBridgeRun must not send it to /replay, and a fork source is refused before any request.
// Against the fake bridge (test/fake-bridge.mjs), which records every /runs and /replay request it answers.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentWorkflowCheckpoint, AgentWorkflowStreamEvent } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { bridgeEntryKind, startBridge } from "./kind.js";

const FAKE = fileURLToPath(new URL("../test/fake-bridge.mjs", import.meta.url));
const roots: string[] = [];
const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const EDIT_ONLY = { id: "edit", state: "native", framework: "langgraph", stateEdit: "native-update-only-v1" };
const REPLAYABLE = { id: "graph", state: "native", framework: "langgraph", checkpointReplay: "idle-root-sdk-v1", stateEdit: "native-update-only-v1" };

async function open(entries: readonly object[]) {
  const root = mkdtempSync(path.join(tmpdir(), "replay-gate-"));
  roots.push(root);
  const dataRoot = path.join(root, ".omega", "bridge");
  const started = await startBridge({
    source: { id: "bridge", module: "./omega.studio.json#bridge", argv: [process.execPath, FAKE, "--mode", "serve", "--entries", JSON.stringify(entries)], cwd: root, env: [] },
    root, dataRoot, timeoutMs: 20_000, output: () => undefined, environment: { PATH: process.env.PATH ?? "/usr/bin", OMEGA_SERVE_TOKEN: "sha256:x" }
  });
  if (!started.ok) throw new Error("the bridge did not start");
  stops.push(() => started.process.stop());
  const calls = (name: string) => {
    const file = path.join(dataRoot, "process", name);
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  };
  const app = (id: string) => {
    const body = bridgeEntryKind.load(started.values.find((item) => item.entry.id === id)!);
    return { body, app: body.fixture.app };
  };
  return { calls, app };
}

/** The mapped checkpoints a first run on a thread leaves (the fake bridge answers sdk-1 then sdk-2). */
async function firstRun(harness: Awaited<ReturnType<typeof open>>, id: string, thread: string): Promise<AgentWorkflowCheckpoint[]> {
  const events: AgentWorkflowStreamEvent[] = [];
  const { app, body } = harness.app(id);
  const output = await app.runWorkflow(body.workflow, "go", { sessionId: thread, onEvent: (event: AgentWorkflowStreamEvent) => { events.push(event); } });
  expect(output.status).toBe("succeeded");
  return events.filter((event) => event.kind === "workflow.checkpointed" && event.checkpoint?.phase === "after_superstep").map((event) => event.checkpoint!);
}

describe("the replay gate for a state-edit-only entry", () => {
  it("R3-GATE-RUN: a mapped root checkpoint with no edit marker continues through /runs, never /replay", async () => {
    const harness = await open([EDIT_ONLY]);
    const [checkpoint] = await firstRun(harness, "edit", "t-1");
    expect(checkpoint?.state.bridge).toMatchObject({ sdkCheckpoint: { threadId: "t-1", checkpointNs: "", checkpointId: "sdk-1" } });
    const { app, body } = harness.app("edit");
    await app.resumeWorkflow(body.workflow, "go", { checkpoint: checkpoint!, previousSteps: [], previousCheckpoints: [], sessionId: "t-1" });
    expect(harness.calls("replay.json")).toEqual([]);
    expect(harness.calls("runs.json").map((call) => call.entryId)).toEqual(["edit", "edit"]);
  });

  it("R3-GATE-FORK: a fork source is checkpoint_not_forkable 409 before any request", async () => {
    const harness = await open([EDIT_ONLY]);
    const [checkpoint] = await firstRun(harness, "edit", "t-2");
    const fork = { ...checkpoint!, state: { ...checkpoint!.state, bridge: { ...(checkpoint!.state.bridge as object), studioFork: "replay" } } } as AgentWorkflowCheckpoint;
    const { app, body } = harness.app("edit");
    await expect(app.resumeWorkflow(body.workflow, "go", { checkpoint: fork, previousSteps: [], previousCheckpoints: [], sessionId: "t-2" }))
      .rejects.toMatchObject({ status: 409, code: "checkpoint_not_forkable" });
    expect(harness.calls("replay.json")).toEqual([]);
    expect(harness.calls("runs.json")).toHaveLength(1);
  });

  it("R3-GATE-CONTROL: a replay-capable entry still replays the same checkpoint through /replay", async () => {
    const harness = await open([REPLAYABLE]);
    const [checkpoint] = await firstRun(harness, "graph", "t-3");
    const fork = { ...checkpoint!, state: { ...checkpoint!.state, bridge: { ...(checkpoint!.state.bridge as object), studioFork: "replay" } } } as AgentWorkflowCheckpoint;
    const { app, body } = harness.app("graph");
    await app.resumeWorkflow(body.workflow, "go", { checkpoint: fork, previousSteps: [], previousCheckpoints: [], sessionId: "t-3" });
    expect(harness.calls("replay.json")).toHaveLength(1);
    expect(harness.calls("runs.json")).toHaveLength(1);
  });
});
