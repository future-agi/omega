// A late subagent end is kept only for the run whose attempt it arrives on, a record error other than the log's
// settled refusal still fails the attempt, and the kept metadata is bounded. In-process path: the runner's event hook
// of a settled attempt is driven directly after the run ends.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep } from "@omega/core";
import { withStudioToken, type StudioRunView, type StudioTraceTree } from "@omega/studio-protocol";

const hooks = vi.hoisted(() => ({ onEvents: [] as Array<(event: unknown) => unknown>, failRecord: undefined as Error | undefined, held: undefined as ((runId: string) => Promise<void>) | undefined }));

vi.mock("../stream/modes/attempt-taps.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../stream/modes/attempt-taps.js")>();
  return {
    ...actual,
    runWithStudioTaps: (options: { onEvent: (event: unknown) => unknown }, body: unknown) => {
      hooks.onEvents.push(options.onEvent);
      return (actual.runWithStudioTaps as (o: unknown, b: unknown) => unknown)(options, body);
    }
  };
});
vi.mock("../runs/async-checkpoint-persistence.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../runs/async-checkpoint-persistence.js")>();
  return {
    ...actual,
    createStudioAttemptRecorder: (...args: Parameters<typeof actual.createStudioAttemptRecorder>) => {
      const recorder = actual.createStudioAttemptRecorder(...args);
      return new Proxy(recorder, {
        get(target, key) {
          if (key === "record") return (event: { kind?: string }) => {
            if (hooks.failRecord !== undefined && event.kind === "studio.subagent") throw hooks.failRecord;
            return target.record(event as Parameters<typeof target.record>[0]);
          };
          const value = Reflect.get(target, key, target) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        }
      });
    }
  };
});

const { loadWorkflowEntry } = await import("../project/kinds/workflow.js");
const { startStudioServer } = await import("../server.js");
const { StudioDevStore } = await import("../store/dev-store.js");
const { StudioRunOwnershipLost } = await import("../runs/run-index.js");

const TOKEN = "studio_unit_test_token_late_identity_r7_000";
const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));
const flow = defineWorkflow({ id: "plain", name: "Plain", steps: [inputStep("input"), outputStep("done")] });
// A step that, while the runner still runs, hands its run id to the test and waits for it.
const hold = tool({
  name: "hold", description: "Waits for the test while the run runs.", inputSchema: {},
  execute: async (_input: Record<string, unknown>, context) => { await hooks.held?.(context.runId); return { held: true }; }
});
const holding = defineWorkflow({ id: "holding", name: "Holding", steps: [inputStep("input"), toolStep("hold", hold), outputStep("done")] });

let server: Awaited<ReturnType<typeof startStudioServer>>;
let devStore: Awaited<ReturnType<typeof StudioDevStore.open>>;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "omega-studio-late-r7-"));
  const app = createOmega({ tools: [hold] });
  const project = {
    name: "late-r7", root: process.cwd(), source: "manifest", secretValues: [],
    entries: [{
      id: "plain", kind: "workflow", label: "Plain", source: { module: "./entries/plain.ts", export: "flow" },
      body: loadWorkflowEntry(flow, { module: { app }, where: "./entries/plain.ts#flow" })
    }, {
      id: "holding", kind: "workflow", label: "Holding", source: { module: "./entries/holding.ts", export: "holding" },
      body: loadWorkflowEntry(holding, { module: { app }, where: "./entries/holding.ts#holding" })
    }]
  } as unknown as Parameters<typeof startStudioServer>[0]["project"];
  devStore = await StudioDevStore.open({ location: path.join(dir, "studio", "studio.sqlite") });
  server = await startStudioServer({ token: TOKEN, project, devStore });
}, 60_000);

afterAll(async () => {
  await server?.close();
  devStore?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function start(): Promise<{ run: StudioRunView; onEvent: (event: unknown) => unknown }> {
  const before = hooks.onEvents.length;
  const response = await fetch(`${server.url}/studio/v1/runs`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ entry: "plain", input: {} })
  });
  const run = await response.json() as StudioRunView;
  expect(run.status).toBe("succeeded");
  expect(hooks.onEvents.length).toBeGreaterThan(before);
  return { run, onEvent: hooks.onEvents[hooks.onEvents.length - 1]! };
}
async function sessionsOf(runId: string): Promise<string[]> {
  const response = await fetch(`${server.url}/studio/v1/runs/${runId}/trace-tree`);
  expect(response.status).toBe(200);
  return ((await response.json() as StudioTraceTree).subagents ?? []).map((row) => row.id);
}
const end = (runId: string, sessionId: string, extra: Record<string, unknown> = {}) => ({
  kind: "studio.subagent", timestamp: new Date().toISOString(), workflowId: "plain", workflowRunId: runId, traceId: "trace",
  metadata: {
    phase: "finished", sessionId, subagentRunId: `${sessionId}_run`, parentSessionId: null, task: "t", profileName: "p", runtime: "shell",
    at: new Date().toISOString(), durationMs: 5, exitCode: 0, code: null, message: null, childRunId: null, ...extra
  }
});

describe("a late subagent end on a settled in-process attempt", () => {
  it("naming another run is kept for neither run", async () => {
    const a = await start();
    const b = await start();
    await Promise.resolve(a.onEvent(end(b.run.id, "forged_session_r7"))).catch(() => undefined);
    expect(await sessionsOf(b.run.id)).not.toContain("forged_session_r7_run");
    expect(await sessionsOf(a.run.id)).not.toContain("forged_session_r7_run");
  }, 30_000);

  it("naming its own run is kept for that run", async () => {
    const a = await start();
    await a.onEvent(end(a.run.id, "own_session_r7"));
    expect(await sessionsOf(a.run.id)).toContain("own_session_r7_run");
  }, 30_000);

  it("rejects when the recorder fails with an error that is not the log's settled refusal", async () => {
    const a = await start();
    hooks.failRecord = new Error("disk is on fire");
    try {
      await expect(Promise.resolve().then(() => a.onEvent(end(a.run.id, "failing_session_r7")))).rejects.toThrow(/disk is on fire/);
    } finally { hooks.failRecord = undefined; }
  }, 30_000);
});

describe("keepLateSubagentEnd", () => {
  it("holds metadata of at most 16384 serialized bytes, however large the event is", async () => {
    const { keepLateSubagentEnd } = await import("./late-events.js");
    const held: unknown[] = [];
    const sink = { addLateSubagent: (_runId: string, metadata: unknown) => { held.push(metadata); } };
    const huge = end("run_a", "huge_session_r7", { task: "x".repeat(1_000_000), message: "y".repeat(1_000_000), extra: "z".repeat(1_000_000) });
    (keepLateSubagentEnd as (s: typeof sink, e: unknown, runId: string) => boolean)(sink, huge, "run_a");
    for (const metadata of held) expect(JSON.stringify(metadata).length).toBeLessThanOrEqual(16_384);
  });

  it("keeps an end only for the run id it is given", async () => {
    const { keepLateSubagentEnd } = await import("./late-events.js");
    const held: string[] = [];
    const sink = { addLateSubagent: (runId: string) => { held.push(runId); } };
    const keep = keepLateSubagentEnd as (s: typeof sink, e: unknown, runId: string) => boolean;
    expect(keep(sink, end("run_b", "s1"), "run_a")).toBe(false);
    expect(held).toEqual([]);
    expect(keep(sink, end("run_a", "s2"), "run_a")).toBe(true);
    expect(held).toEqual(["run_a"]);
  });
});

describe("the log's owner-fence refusal of a subagent's end", () => {
  it("fails the attempt while the runner still runs (another attempt took the run over)", async () => {
    let outcome: unknown = "not called";
    hooks.held = async (runId) => {
      const onEvent = hooks.onEvents[hooks.onEvents.length - 1]!;
      hooks.failRecord = new StudioRunOwnershipLost(runId);
      try {
        outcome = await Promise.resolve().then(() => onEvent(end(runId, "takeover_session_r7"))).then(() => "kept", (error: unknown) => error);
      } finally { hooks.failRecord = undefined; }
    };
    try {
      await fetch(`${server.url}/studio/v1/runs`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ entry: "holding", input: {} })
      });
    } finally { hooks.held = undefined; }
    expect(outcome).toBeInstanceOf(StudioRunOwnershipLost);
  }, 30_000);

  it("fails a settled attempt's end when the refusal names another run", async () => {
    const a = await start();
    hooks.failRecord = new StudioRunOwnershipLost("studio_run_other_r7");
    try {
      await expect(Promise.resolve().then(() => a.onEvent(end(a.run.id, "other_refusal_session_r7")))).rejects.toBeInstanceOf(StudioRunOwnershipLost);
    } finally { hooks.failRecord = undefined; }
    expect(await sessionsOf(a.run.id)).not.toContain("other_refusal_session_r7_run");
  }, 30_000);

  it("keeps a settled attempt's own end when the refusal names its run", async () => {
    const a = await start();
    hooks.failRecord = new StudioRunOwnershipLost(a.run.id);
    try { await a.onEvent(end(a.run.id, "own_refusal_session_r7")); } finally { hooks.failRecord = undefined; }
    expect(await sessionsOf(a.run.id)).toContain("own_refusal_session_r7_run");
  }, 30_000);
});
