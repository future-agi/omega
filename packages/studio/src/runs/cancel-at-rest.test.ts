// A cancel that lands after a run's runner stopped but before its attempt returned, over the real HTTP routes in one
// process on Studio's SQLite dev store. Scripted (deterministic): no model. Each entry's app is wrapped so its
// runWorkflow holds the runner's own result until the test lets it go: that is the window a busy omega dev opens
// between the worker's last event and its result reaching the host (the page already shows the step waiting; the
// studio-ui reduced-motion e2e met it at load 144). A cancel is a decision, never a failure (runs/cancel.ts): a run
// that stopped to wait is cancelled and stays claimed; a run that had already succeeded keeps its own result.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, workflowRunBreakpointPause, type AgentWorkflowRunOutput
} from "@omega/core";
import { StudioClient, StudioClientError } from "@omega/studio-protocol";
import { app as reviewApp, workflow as review } from "../../fixtures/studio-fixture/entries/review-gate.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import type { StudioWorkflowApp } from "./executor.js";

const echo = defineWorkflow({ id: "echo", name: "Echo", steps: [inputStep("input"), outputStep("final")] });
const echoApp = createOmega({ trace: new InMemoryTraceSink() });

/** `app` with its runWorkflow holding the runner's result until `release`; `ran` resolves with that result at once. */
function held(app: StudioWorkflowApp) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let returned!: (run: AgentWorkflowRunOutput) => void;
  const ran = new Promise<AgentWorkflowRunOutput>((resolve) => { returned = resolve; });
  let signal: AbortSignal | undefined;
  const wrapped: StudioWorkflowApp = {
    runWorkflow: async (workflow, input, options) => {
      signal = (options as { signal?: AbortSignal } | undefined)?.signal;
      const run = await app.runWorkflow(workflow, input, options);
      returned(run);
      await gate;
      return run;
    },
    resumeWorkflow: (workflow, input, options) => app.resumeWorkflow(workflow, input, options)
  };
  return { app: wrapped, ran, release, aborted: () => signal?.aborted === true };
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function start() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-cancel-at-rest-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const gates = { review: held(reviewApp), echo: held(echoApp) };
  const entry = (id: string, definition: typeof review, app: StudioWorkflowApp) => ({
    id, kind: "workflow", label: id, source: { module: `./${id}.ts`, export: "workflow" },
    body: { workflow: definition.workflow, agents: [], tools: [], fixture: { workflow: definition.workflow, app, definition } }
  });
  const project: StudioProject = {
    name: "cancel-at-rest", root: dir, source: "manifest", secretValues: [],
    entries: [entry("review-gate", review, gates.review.app), entry("echo", echo, gates.echo.app)]
  };
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => {
    gates.review.release(); gates.echo.release();
    await server.close(); devStore.close(); await rm(dir, { recursive: true, force: true });
  });
  return { devStore, gates, client: new StudioClient({ baseUrl: server.url, token: server.token }) };
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  try { await promise; } catch (error) { if (error instanceof StudioClientError) return error; throw error; }
  throw new Error("expected a refusal");
}

describe("a cancel between a run's runner stopping and its attempt returning (scripted, no model)", () => {
  it("the runner stopped to wait for a decision: the run is Cancelled, never Failed, and no approval resumes it", async () => {
    const { client, devStore, gates } = await start();
    const run = await client.run({ entry: "review-gate", input: { note: "motion" } }, { background: true });
    const parked = await gates.review.ran;
    expect(parked.status).toBe("waiting");
    const cancelling = client.cancel(run.id);
    await expect.poll(gates.review.aborted).toBe(true);
    gates.review.release();
    expect((await cancelling).status).toBe("cancelled");
    expect((await client.getRun(run.id)).status).toBe("cancelled");
    expect((await client.listRuns()).runs.find((item) => item.id === run.id)?.status).toBe("cancelled");
    // The waiting record stays claimed by the cancel, so the decision it waited for can no longer resume it.
    expect((await devStore.runs.get(run.id))?.metadata).toHaveProperty("workflowRunClaim");
    const approve = await refusal(client.resume(run.id, { checkpointId: parked.checkpoints.at(-1)!.id, approval: { nodeId: "review", approved: true } }));
    expect(approve.status).toBe(409);
    expect((await client.getRun(run.id)).status).toBe("cancelled");
  });

  it("the runner paused at a breakpoint: the run is Cancelled, never Failed, and Continue cannot take it", async () => {
    const { client, devStore, gates } = await start();
    const run = await client.run({ entry: "echo", input: "b", breakpoints: { before: ["final"] } }, { background: true });
    // Core's runner reports a breakpoint stop as waiting, with the pause Studio reads as paused.
    const stopped = await gates.echo.ran;
    expect([stopped.status, workflowRunBreakpointPause(stopped) !== undefined]).toEqual(["waiting", true]);
    const cancelling = client.cancel(run.id);
    await expect.poll(gates.echo.aborted).toBe(true);
    gates.echo.release();
    expect((await cancelling).status).toBe("cancelled");
    expect((await devStore.runs.get(run.id))?.metadata).toHaveProperty("workflowRunClaim");
    expect((await refusal(client.continueRun(run.id))).status).toBe(409);
    expect((await client.getRun(run.id)).status).toBe("cancelled");
  });

  it("the runner had already succeeded: the run keeps Succeeded, and the cancel says it ended on its own", async () => {
    const { client, gates } = await start();
    const run = await client.run({ entry: "echo", input: "a" }, { background: true });
    expect((await gates.echo.ran).status).toBe("succeeded");
    const cancelling = refusal(client.cancel(run.id));
    await expect.poll(gates.echo.aborted).toBe(true);
    gates.echo.release();
    const refused = await cancelling;
    expect([refused.status, refused.code, refused.details?.status]).toEqual([409, "run_not_cancellable", "succeeded"]);
    expect((await client.getRun(run.id))).toMatchObject({ status: "succeeded", output: "a" });
  });
});
