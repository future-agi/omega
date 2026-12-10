// A child that ends after its turn settled: the trace tree of the run lists it as finished. The workflow's tool step
// starts a shell child with the supervisor and returns at once (the child outlives the turn); the child's exit, some
// hundreds of milliseconds later, records `subagent.finished` on the app's trace sink after the run is settled. The
// route's `subagents` carries that end (status, endedAt, durationMs). Deterministic: one short local node process.
// The worker path (a run in a worker process) has no helper here that records a late event; it is not covered.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createOmega, createShellSubagentProfile, defineWorkflow, InMemoryTraceSink, inputStep, LocalSandbox, outputStep, SubagentSupervisor, tool, toolStep
} from "@omega/core";
import { withStudioToken, type StudioRunView, type StudioSubagent, type StudioTraceTree } from "@omega/studio-protocol";
import { loadWorkflowEntry } from "../project/kinds/workflow.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const TOKEN = "studio_unit_test_token_subagent_tree_000000";
const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));
const CHILD_MS = 700;

const trace = new InMemoryTraceSink();
const supervisors: SubagentSupervisor[] = [];
const spawnAndLeave = tool({
  name: "spawn_and_leave",
  description: "Starts one subagent and returns without waiting for it.",
  inputSchema: {},
  execute: async (_input: Record<string, unknown>, context) => {
    const supervisor = new SubagentSupervisor({ maxConcurrent: 1, maxDepth: 1 });
    supervisors.push(supervisor);
    const profile = createShellSubagentProfile({ id: "late", name: "Late", command: process.execPath, args: ["-e", `setTimeout(() => {}, ${CHILD_MS})`] });
    const session = await supervisor.start({
      task: "Outlive the turn", profile, sandbox: new LocalSandbox(process.cwd()), trace, parent: { traceId: context.traceId, runId: context.runId }
    });
    return { started: session.id };
  }
});
const leave = defineWorkflow({ id: "leave", name: "Leave", steps: [inputStep("input"), toolStep("spawn", spawnAndLeave), outputStep("done")] });

let server: StudioServerHandle;
let devStore: StudioDevStore;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "omega-studio-late-end-"));
  const app = createOmega({ tools: [spawnAndLeave], trace });
  const project: StudioProject = {
    name: "late-end", root: process.cwd(), source: "manifest", secretValues: [],
    entries: [{
      id: "leave", kind: "workflow", label: "Leave", source: { module: "./entries/leave.ts", export: "leave" },
      body: loadWorkflowEntry(leave, { module: { app }, where: "./entries/leave.ts#leave" })
    }]
  };
  devStore = await StudioDevStore.open({ location: path.join(dir, "studio", "studio.sqlite") });
  server = await startStudioServer({ token: TOKEN, project, devStore });
}, 60_000);

afterAll(async () => {
  for (const supervisor of supervisors) supervisor.dispose();
  await server?.close();
  devStore?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function read(runId: string): Promise<StudioTraceTree> {
  const response = await fetch(`${server.url}/studio/v1/runs/${runId}/trace-tree`);
  expect(response.status).toBe(200);
  return await response.json() as StudioTraceTree;
}
const only = (tree: StudioTraceTree): StudioSubagent => {
  expect(tree.subagents ?? []).toHaveLength(1);
  return tree.subagents![0]!;
};

describe("a subagent that ends after its turn settled", () => {
  it("is running when the turn ends, then finished on the trace tree with its end and duration", async () => {
    const response = await fetch(`${server.url}/studio/v1/runs`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ entry: "leave", input: {} })
    });
    const run = await response.json() as StudioRunView;
    expect(run.status).toBe("succeeded");
    const early = only(await read(run.id));
    expect(early.endedAt).toBeNull();
    // The child's exit records its end on the sink, after the run settled.
    await new Promise((resolve) => setTimeout(resolve, CHILD_MS + 1_000));
    expect(trace.events.some((event) => event.kind === "subagent.finished" || event.kind === "subagent.failed")).toBe(true);
    const late = only(await read(run.id));
    expect(late.status).toBe("finished");
    expect(late.endedAt).not.toBeNull();
    expect(Date.parse(late.endedAt!)).toBeGreaterThan(Date.parse(early.startedAt!));
    expect(late.durationMs).toBeGreaterThan(0);
  }, 30_000);
});
