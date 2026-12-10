// The switch that lets a fork, replay or state write run under a changed graph: allowGraphChange, honoured only when it is
// exactly true and only together with acknowledgeDrift. Scripted (deterministic) function models; no network.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, agentStep, createOmega, decisionStep, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, workflowEdge, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioClientError, type StudioRunView } from "@omega/studio-protocol";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const FAST = JSON.stringify({ route: "fast" });
const SLOW = JSON.stringify({ route: "slow" });
const TO_SLOW = [{ nodeId: "route", op: "replace" as const, path: "/content", value: SLOW }];
const WARNING = "This run uses a workflow graph that changed since the checkpoint because allowGraphChange is true.";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** The fixture's `router` with a deterministic function model. `slow-config` renames an edge id: a label would not change the graph fingerprint, an edge id does. */
function routerEntry(edit: "none" | "slow-config" = "none"): StudioProjectEntry {
  const model = functionModel({ id: "fork-graph-change-scripted-deterministic", respond: async () => FAST });
  const route = agent({ id: "route-agent", name: "Route", model: model.id, instructions: "Route.", memory: false });
  const definition = defineWorkflow({
    id: "router", name: "Router",
    steps: [inputStep("input"), agentStep("route", route), decisionStep("fast", { label: "Fast lane" }),
      decisionStep("slow", { label: "Slow lane" }), outputStep("final")],
    edges: [
      workflowEdge("input", "route"),
      workflowEdge("route", "fast", { kind: "branch", condition: { path: "output.content", equals: FAST } }),
      workflowEdge("route", "slow", { kind: "branch", condition: { path: "output.content", equals: SLOW } }),
      workflowEdge("fast", "final"),
      workflowEdge("slow", "final", edit === "slow-config" ? { id: "slow-to-final-changed" } : {})
    ]
  });
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  return entry("router", definition, app);
}

function entry(id: string, definition: { readonly workflow: AgentWorkflow }, app: unknown): StudioProjectEntry {
  const workflow = definition.workflow;
  return {
    id, kind: "workflow", label: id, source: { module: `./entries/${id}.ts`, export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, app: app as never, definition: definition as never } }
  };
}

async function start(dir: string, router: StudioProjectEntry = routerEntry()) {
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const project: StudioProject = { name: "fork-graph-change", root: dir, source: "manifest", secretValues: [], entries: [router] };
  const server = await startStudioServer({ project, devStore });
  const stop = async () => { await server.close(); devStore.close(); };
  cleanups.push(stop);
  return { client: new StudioClient({ baseUrl: server.url, token: server.token }), server, devStore, stop };
}

function workspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-fork-graph-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  try { await promise; } catch (error) { if (error instanceof StudioClientError) return error; throw error; }
  throw new Error("expected a refusal");
}

const afterRoute = (run: StudioRunView) => run.checkpoints.find((item) => item.phase === "after_superstep" && item.completedNodeIds.includes("route"))!;

/** A parent run written under the original graph, then a server over the same store whose graph changed. */
async function changedGraph() {
  const dir = workspace();
  const first = await start(dir);
  const thread = await first.client.createThread({ entryId: "router" });
  const parent = await first.client.runOnThread(thread.id, { input: { question: "where?" } });
  const at = afterRoute(parent);
  await first.stop();
  const changed = await start(dir, routerEntry("slow-config"));
  return { changed, thread, parent, at };
}

const forkPath = (runId: string, preview = false) => `/studio/v1/runs/${encodeURIComponent(runId)}/fork${preview ? "?dryRun=1" : ""}`;
const statePath = (threadId: string) => `/studio/v1/threads/${encodeURIComponent(threadId)}/state`;

/** The status and code of a request that is expected to be refused, or "accepted" when it was not. */
async function outcome(promise: Promise<unknown>): Promise<{ status: number | "accepted"; code?: string }> {
  try { await promise; return { status: "accepted" }; } catch (error) {
    if (error instanceof StudioClientError) return { status: error.status, code: error.code };
    throw error;
  }
}

/** The core record's input metadata for a run, read from the run store. */
async function coreMetadata(devStore: StudioDevStore, runId: string): Promise<Record<string, unknown> | undefined> {
  const record = (await devStore.runs.get(runId)) as unknown as { input?: { metadata?: Record<string, unknown> } } | undefined;
  return record?.input?.metadata;
}

describe("allowGraphChange over /studio/v1", () => {
  it("allowGraphChange: true with acknowledgeDrift forks, replays and writes state under the changed graph, and the plan carries the graph change warning", async () => {
    const { changed, thread, parent, at } = await changedGraph();
    const results: unknown[] = [];
    for (const patch of [undefined, TO_SLOW]) {
      const request = { checkpointId: at.id, acknowledgeDrift: true, allowGraphChange: true, ...(patch === undefined ? {} : { patch }) };
      const preview = await changed.client.send<{ plan: { graphChange?: { warning: string } } }>("POST", forkPath(parent.id, true), request).catch((error: unknown) => error);
      const forked = await changed.client.send<{ plan: { graphChange?: { warning: string } } }>("POST", forkPath(parent.id), request).catch((error: unknown) => error);
      results.push(preview, forked);
    }
    const written = await changed.client.send("POST", statePath(thread.id),
      { values: { content: SLOW }, asNode: "route", checkpointId: at.id, acknowledgeDrift: true, allowGraphChange: true }).catch((error: unknown) => error);
    results.push(written);
    const failed = results.filter((item) => item instanceof Error);
    expect(failed.map((item) => (item as StudioClientError).status)).toEqual([]);
    for (const item of results.slice(0, 4)) expect((item as { plan: { graphChange?: { warning: string } } }).plan.graphChange).toEqual({ warning: WARNING });
  }, 30_000);

  it("the new run's metadata carries a value-free graphChangeAccepted marker that a later fork does not inherit", async () => {
    const { changed, parent, at } = await changedGraph();
    const request = { checkpointId: at.id, acknowledgeDrift: true, allowGraphChange: true };
    const viaToken = await changed.client.send<{ run: StudioRunView }>("POST", forkPath(parent.id), request).catch((error: unknown) => error);
    const viaPage = await changed.client.send<{ run: StudioRunView }>("POST", forkPath(parent.id), request, { origin: changed.server.url }).catch((error: unknown) => error);
    expect(viaToken).not.toBeInstanceOf(Error);
    expect(viaPage).not.toBeInstanceOf(Error);
    const tokenMeta = await coreMetadata(changed.devStore, (viaToken as { run: StudioRunView }).run.id);
    const pageMeta = await coreMetadata(changed.devStore, (viaPage as { run: StudioRunView }).run.id);
    const tokenMarker = tokenMeta?.graphChangeAccepted as Record<string, unknown> | undefined;
    const pageMarker = pageMeta?.graphChangeAccepted as Record<string, unknown> | undefined;
    expect(Object.keys(tokenMarker ?? {}).sort()).toEqual(["at", "by"]);
    expect(tokenMarker?.by).toBe("studio_token");
    expect(typeof tokenMarker?.at).toBe("string");
    expect(Object.keys(pageMarker ?? {}).sort()).toEqual(["at", "by"]);
    expect(pageMarker?.by).toBe("studio_page");
    // A later fork of the accepted run, taken without the switch, starts clean.
    const child = (viaToken as { run: StudioRunView }).run;
    const childAt = child.checkpoints.at(-2);
    const later = await changed.client.send<{ run: StudioRunView }>("POST", forkPath(child.id), { checkpointId: childAt?.id ?? at.id, acknowledgeDrift: true })
      .catch((error: unknown) => error);
    expect(later).not.toBeInstanceOf(Error);
    const laterMeta = await coreMetadata(changed.devStore, (later as { run: StudioRunView }).run.id);
    const laterMarker = laterMeta?.graphChangeAccepted as Record<string, unknown> | undefined;
    expect(laterMarker).toBeUndefined();
  }, 30_000);

  it("allowGraphChange: false answers 409 checkpoint_not_forkable like no switch, and other values answer 400 without echoing the value", async () => {
    const { changed, parent, at } = await changedGraph();
    const base = { checkpointId: at.id, acknowledgeDrift: true };
    const off = await outcome(changed.client.send("POST", forkPath(parent.id), { ...base, allowGraphChange: false }));
    expect(off).toEqual({ status: 409, code: "checkpoint_not_forkable" });
    for (const value of ["true", 1, null, "SENTINEL-7"]) {
      const refused = await refusal(changed.client.send("POST", forkPath(parent.id), { ...base, allowGraphChange: value }));
      expect([refused.status, refused.code]).toEqual([400, "invalid_request"]);
      expect(refused.message).toBe("fork request allowGraphChange must be true or false");
      expect(refused.details?.field).toBe("allowGraphChange");
      expect(JSON.stringify([refused.message, refused.details])).not.toContain("SENTINEL-7");
    }
  }, 30_000);

  it("acknowledgeDrift alone under a changed graph answers 409 checkpoint_not_forkable", async () => {
    const { changed, parent, at } = await changedGraph();
    const refused = await refusal(changed.client.send("POST", forkPath(parent.id), { checkpointId: at.id, acknowledgeDrift: true }));
    expect([refused.status, refused.code]).toEqual([409, "checkpoint_not_forkable"]);
  }, 30_000);
});
