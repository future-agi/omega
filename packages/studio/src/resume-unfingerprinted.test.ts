// A Studio resume of a checkpoint written before graph fingerprints is refused (409) unless the request says
// allowUnfingerprintedCheckpoint: true; a refusal leaves the run waiting and unclaimed so the same resume can be retried.
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentWorkflowRunner, InMemoryWorkflowRunStore, WORKFLOW_RUN_CLAIM_METADATA_KEY, workflowRunClaimId, type AgentWorkflow, type JsonObject, type WorkflowRunRecord } from "@omega/core";
import { withStudioToken } from "@omega/studio-protocol";
import type { StudioWorkflowApp } from "./runs/executor.js";
import { startStudioServer, type StudioServerHandle } from "./server.js";
import { StudioIpcRemoteError, type StudioIpcError } from "./worker/ipc.js";
import type { StudioWorkerEntry, StudioWorkerProject } from "./worker/messages.js";
import { remoteProject } from "./worker/remote-project.js";

const TOKEN = "studio_unit_test_token_00000000000000000000";
const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));
const LEGACY_WARNING = "A workflow checkpoint without a graph fingerprint was resumed";

const handles: StudioServerHandle[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
});

const workflow: AgentWorkflow = {
  id: "unfingerprinted-approval", name: "Unfingerprinted approval", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "gate", kind: "approval", config: { approvalId: "ship", reason: "Approve" } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.gate" } }
  ],
  edges: [
    { id: "input-gate", source: "input", target: "gate" },
    { id: "gate-final", source: "gate", target: "final" }
  ]
};
const post = (server: StudioServerHandle, route: string, body: unknown) => fetch(server.url + route, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
});
function legacyWarnings(warn: ReturnType<typeof vi.spyOn>): number {
  return warn.mock.calls.filter((call) => typeof call[0] === "string" && call[0].startsWith(LEGACY_WARNING)).length;
}

/** Parks an approval run, then rewrites its stored record (same id) with every checkpoint's graph fingerprint removed, or replaced by `print`. */
async function setup(print?: string) {
  const store = new InMemoryWorkflowRunStore();
  const server = await startStudioServer({ token: TOKEN, store, fixture: { workflow } });
  handles.push(server);
  const parked = await post(server, "/studio/v1/runs", { input: "hello" }).then((r) => r.json()) as { id: string };
  const current = (await store.get(parked.id))!;
  const checkpoints = current.run.checkpoints.map((checkpoint) => {
    const { graphFingerprint: _dropped, ...rest } = checkpoint;
    return print === undefined ? rest : { ...rest, graphFingerprint: print };
  });
  await store.saveIf(parked.id, (record) => record === undefined ? undefined : {
    workflow: record.workflow, input: record.input, run: { ...record.run, checkpoints }, streamEvents: record.streamEvents,
    ...(record.metadata === undefined ? {} : { metadata: record.metadata }), createdAt: record.createdAt
  });
  const stripped = (await store.get(parked.id))!;
  expect(stripped.run.checkpoints.every((checkpoint) => checkpoint.graphFingerprint === print)).toBe(true);
  return { store, server, id: parked.id, route: `/studio/v1/runs/${parked.id}/resume`, checkpointId: stripped.run.checkpoints.at(-1)!.id };
}
const approve = { nodeId: "gate", approved: true };
const claimOf = (record: WorkflowRunRecord | undefined) => workflowRunClaimId(record);

describe("Studio resume of an unfingerprinted checkpoint", () => {
  it("a Studio resume of an unfingerprinted checkpoint answers 409 and keeps the run waiting and unclaimed, then resumes with allowUnfingerprintedCheckpoint: true and warns once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { store, server, id, route, checkpointId } = await setup();

    const refused = await post(server, route, { checkpointId, approval: approve });
    const refusedBody = await refused.text();
    expect(refused.status, refusedBody).toBe(409);
    expect(refusedBody).toContain("This workflow checkpoint has no graph fingerprint.");
    const shown = await fetch(server.url + `/studio/v1/runs/${id}`).then((r) => r.json()) as { status: string };
    expect(shown.status).toBe("waiting");
    const waiting = await store.get(id);
    expect(waiting?.status).toBe("waiting");
    expect(claimOf(waiting)).toBeUndefined();
    expect(waiting?.metadata?.[WORKFLOW_RUN_CLAIM_METADATA_KEY]).toBeUndefined();
    expect(legacyWarnings(warn)).toBe(0);

    const resumed = await post(server, route, { checkpointId, approval: approve, allowUnfingerprintedCheckpoint: true });
    const resumedBody = await resumed.text();
    expect(resumed.status, resumedBody).toBe(200);
    expect(((JSON.parse(resumedBody) as JsonObject).status)).toBe("succeeded");
    expect((await store.get(id))?.status).toBe("succeeded");
    expect(legacyWarnings(warn)).toBe(1);
  });

  it("a Studio resume with a non-boolean allowUnfingerprintedCheckpoint answers 400 'must be true or false' without echoing the value and claims nothing", async () => {
    const { store, server, id, route, checkpointId } = await setup();
    for (const value of ["SENTINEL-7", 1, null]) {
      const response = await post(server, route, { checkpointId, approval: approve, allowUnfingerprintedCheckpoint: value });
      const body = await response.text();
      expect(response.status, body).toBe(400);
      expect(body).toContain("must be true or false");
      expect(body).not.toContain("SENTINEL-7");
      const record = await store.get(id);
      expect(record?.status).toBe("waiting");
      expect(claimOf(record)).toBeUndefined();
    }
  });

  it("a resume under a changed graph answers 409 with the fork to send, never a switch the route refuses", async () => {
    const { store, server, id, route } = await setup("another graph");
    const checkpointId = (await store.get(id))!.run.checkpoints.at(-1)!.id;
    const refused = await post(server, route, { checkpointId, approval: approve });
    const { error } = await refused.json() as { error: { message: string; details: JsonObject } };
    expect(refused.status).toBe(409);
    expect(error.details).toEqual({ refusal: "workflow_graph_changed" });
    expect(error.message).toBe("The workflow graph changed since this checkpoint was written. To run it under the new graph, fork its last checkpoint: "
      + `POST /studio/v1/runs/${id}/fork with checkpointId, "allowGraphChange": true and "acknowledgeDrift": true. The fork is a new run and asks for its approval again.`);
    expect((await store.get(id))?.status).toBe("waiting");
  });

  it("the worker's remote app sends allowUnfingerprintedCheckpoint in its resume point", async () => {
    const entry: StudioWorkerEntry = {
      id: "example", kind: "workflow", label: "Example", source: { module: "./flow.mjs", export: "workflow" },
      body: { workflow, agents: [], tools: [], runnable: true }
    };
    const description: StudioWorkerProject = { name: "remote", root: "/remote-fixture", source: "manifest", entries: [entry], secretValues: [], tracing: "off" };
    const seen: Array<{ from?: Record<string, unknown> }> = [];
    const project = remoteProject(description, 1, async (_generation, attempt) => {
      seen.push(attempt as { from?: Record<string, unknown> });
      throw new Error("recorded");
    });
    const app = project.entries[0]!.body!.fixture!.app!;
    const checkpoint = { id: "cp-1", superstep: 1 } as never;
    const resume = (extra: object) => app.resumeWorkflow(workflow, "x", { checkpoint, previousSteps: [], previousCheckpoints: [checkpoint], ...extra }).catch(() => undefined);
    await resume({ allowUnfingerprintedCheckpoint: true });
    await resume({});
    await resume({ allowUnfingerprintedCheckpoint: "yes" });
    expect(seen[0]?.from?.allowUnfingerprintedCheckpoint).toBe(true);
    expect(seen[1]?.from).not.toHaveProperty("allowUnfingerprintedCheckpoint");
    expect(seen[2]?.from).not.toHaveProperty("allowUnfingerprintedCheckpoint");
  });

  it("a worker's rebuilt WorkflowGraphChangedError answers 409 with core's fixed text, not the worker's message, and releases the claim", async () => {
    const { store, server, id, route, checkpointId } = await parkWithRemoteResumeError({
      name: "WorkflowGraphChangedError", code: "workflow_graph_unfingerprinted", message: "SENTINEL-7 worker text"
    });
    const refused = await post(server, route, { checkpointId, approval: approve });
    const body = await refused.text();
    expect(refused.status, body).toBe(409);
    expect(body).toContain("This workflow checkpoint has no graph fingerprint.");
    expect(body).not.toContain("SENTINEL-7");
    const record = await store.get(id);
    expect(record?.status).toBe("waiting");
    expect(claimOf(record)).toBeUndefined();
  });

  it("a worker error with a graph-refusal code but another name answers 503 and keeps the run claim for recovery", async () => {
    const { store, server, id, route, checkpointId } = await parkWithRemoteResumeError({
      name: "Error", code: "workflow_graph_changed", message: "disk full after the step ran"
    });
    const failed = await post(server, route, { checkpointId, approval: approve });
    const body = await failed.text();
    expect(failed.status, body).toBe(503);
    expect(body).toContain("claim retained for recovery");
    expect(claimOf(await store.get(id))).toBeDefined();
  });
});

/** Parks an approval run through an app whose resume throws `remote` as a worker rebuilds it (a StudioIpcRemoteError). */
async function parkWithRemoteResumeError(remote: StudioIpcError) {
  const store = new InMemoryWorkflowRunStore();
  const app: StudioWorkflowApp = {
    // The run starts as the fixture runner does (Studio's onEvent and step hooks); only the resume is the worker's.
    runWorkflow: (_definition, input, options = {}) => new AgentWorkflowRunner({
      ...(options.onEvent === undefined ? {} : { onEvent: options.onEvent }),
      ...(options.stepHooks === undefined ? {} : { stepHooks: options.stepHooks })
    }).run(workflow, { input }),
    resumeWorkflow: async () => { throw new StudioIpcRemoteError(remote); }
  };
  const server = await startStudioServer({ token: TOKEN, store, fixture: { workflow, app } });
  handles.push(server);
  const parked = await post(server, "/studio/v1/runs", { input: "hello" }).then((r) => r.json()) as { id: string };
  const record = (await store.get(parked.id))!;
  expect(record.status).toBe("waiting");
  return { store, server, id: parked.id, route: `/studio/v1/runs/${parked.id}/resume`, checkpointId: record.run.checkpoints.at(-1)!.id };
}
