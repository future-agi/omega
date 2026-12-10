import { afterEach, describe, expect, it } from "vitest";
import { InMemoryWorkflowRunStore, type AgentWorkflow, type WorkflowRunStore } from "@omega/core";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { loadStudioProject } from "./project/entry-loader.js";
import { discoverStudioProject } from "./project/manifest.js";
import { startStudioServer, type StudioServerHandle } from "./server.js";
import { withStudioToken } from "@omega/studio-protocol";

// The server refuses API requests without its start token; tests start it with this one and send it.
const TOKEN = "studio_unit_test_token_00000000000000000000";
const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));

const handles: StudioServerHandle[] = [];
const roots: string[] = [];
afterEach(async () => {
  try { await Promise.all(handles.splice(0).map((handle) => handle.close())); }
  finally { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); }
});
const workflow: AgentWorkflow = {
  id: "wait", name: "Wait", nodes: [{ id: "reply", kind: "wait", config: { resumeKey: "answer", reason: "Reply" } }], edges: []
};
const post = (server: StudioServerHandle, route: string, body: unknown) => fetch(server.url + route, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
});
async function setup(store: WorkflowRunStore = new InMemoryWorkflowRunStore()) {
  const server = await startStudioServer({ token: TOKEN, store, fixture: { workflow } });
  handles.push(server);
  const parked = await post(server, "/studio/v1/runs", { input: "hello", metadata: { original: "keep", nested: { old: true } } }).then((r) => r.json());
  return { store, server, parked, route: `/studio/v1/runs/${parked.id}/resume`, checkpointId: parked.checkpoints.at(-1).id as string };
}
function reversed(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reversed);
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reversed(item)]));
  return value;
}

describe("Studio resume contracts", () => {
  it("ROW28-R04 keeps native checkpoint state raw for resume while masking served run and replay bytes", async () => {
    const native: AgentWorkflow = {
      id: "inline-env-resume", name: "Inline env resume", entryNodeIds: ["input"], outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "approval", kind: "approval", config: { approvalId: "release", reason: "Approve" } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.input" } }
      ],
      edges: [
        { id: "input-approval", source: "input", target: "approval" },
        { id: "approval-final", source: "approval", target: "final" }
      ]
    };
    const store = new InMemoryWorkflowRunStore();
    const root = mkdtempSync(path.join(tmpdir(), "studio-native-env-resume-"));
    roots.push(root);
    writeFileSync(path.join(root, "flow.mjs"), `export const workflow = ${JSON.stringify(native)};`);
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({
      env: { APP_MODE: "production" }, entries: [{ id: "native", kind: "workflow", module: "./flow.mjs", export: "workflow" }]
    }));
    const env: NodeJS.ProcessEnv = {};
    // As in project/project.test.ts, use Node's loader for the temp .mjs fixture: Vitest rewrites import().
    const nodeRequire = createRequire(import.meta.url);
    const { project } = await loadStudioProject(discoverStudioProject(root), {
      env, importModule: async (url) => nodeRequire(fileURLToPath(url)) as Record<string, unknown>
    });
    expect(env["APP_MODE"]).toBe("production");
    expect(project.secretValues).toContain("production");
    expect(project.entries[0]?.loadError, "the native fixture must load before exercising resume").toBeUndefined();
    expect(project.entries[0]?.body?.fixture).toBeDefined();
    const server = await startStudioServer({ token: TOKEN, project, store });
    handles.push(server);
    const initial = await post(server, "/studio/v1/runs", { entry: "native", input: env["APP_MODE"] });
    const initialBytes = await initial.text();
    expect(initial.status, initialBytes).toBe(200);
    const parked = JSON.parse(initialBytes) as { id: string; status: string; checkpoints: Array<{ id: string }> };
    expect(parked.status).toBe("waiting");
    expect(initialBytes).not.toContain("production");
    const before = (await store.get(parked.id))!;
    expect(JSON.stringify(before.run.checkpoints.at(-1)!.state)).toContain("production");
    expect(JSON.stringify(before.streamEvents)).toContain("production");
    const resumed = await post(server, `/studio/v1/runs/${parked.id}/resume`, {
      checkpointId: parked.checkpoints.at(-1)!.id, metadata: { workflowApprovals: { release: true } }
    });
    const resumedBytes = await resumed.text();
    expect(resumed.status, resumedBytes).toBe(200);
    expect(JSON.parse(resumedBytes)).toMatchObject({ status: "succeeded", output: "[redacted]" });
    const after = (await store.get(parked.id))!;
    expect(after.run.output, "resume must consume production, not the served redacted checkpoint").toBe("production");
    expect(after.run.checkpoints.slice(0, before.run.checkpoints.length)).toEqual(before.run.checkpoints);
    const persistedBytes = JSON.stringify(after);
    const served = await fetch(`${server.url}/studio/v1/runs/${parked.id}`).then((response) => response.text());
    const replay = await fetch(`${server.url}/studio/v1/runs/${parked.id}/stream`).then((response) => response.text());
    for (const bytes of [served, replay]) { expect(bytes).not.toContain("production"); expect(bytes).toContain("[redacted]"); }
    expect(JSON.stringify(await store.get(parked.id)), "served reads never rewrite resumable state").toBe(persistedBytes);
  });

  it("merges old and new metadata even when no wait decision is supplied", async () => {
    const { server, store, parked, route, checkpointId } = await setup();
    const response = await post(server, route, { checkpointId, metadata: { addedContext: "new", nested: { added: true } } });
    expect(response.status).toBe(200);
    const waiting = await response.json();
    expect(waiting.status).toBe("waiting");
    expect((await store.get(parked.id))?.input.metadata).toEqual({ original: "keep", addedContext: "new", nested: { old: true, added: true } });
    const current = waiting.checkpoints.at(-1).id;
    for (const metadata of [
      { original: "replace" }, { nested: { old: false } }, { workflowBudget: { maxModelCalls: 999 } },
      { workflowApprovals: { forged: true } }, { workflowResumes: { forged: true } },
      { workflowResumes: { answer: true }, workflowApprovals: { forged: true } }
    ]) expect((await post(server, route, { checkpointId: current, metadata })).status).toBe(409);
    const resumed = await post(server, route, { checkpointId: current, metadata: { workflowResumes: { answer: "received" }, finalContext: true } });
    expect(resumed.status).toBe(200);
    expect((await resumed.json()).status).toBe("succeeded");
    expect((await store.get(parked.id))?.input.metadata).toMatchObject({ original: "keep", addedContext: "new", finalContext: true });
  });

  it("accepts reordered JSON object keys but rejects changed workflow values", async () => {
    const { server, store, parked, route, checkpointId } = await setup();
    const original = (await store.get(parked.id))!;
    await store.save({ ...original, workflow: { ...original.workflow, name: "Changed" } });
    expect((await post(server, route, { checkpointId })).status).toBe(409);
    expect((await store.get(parked.id))?.metadata?.workflowRunClaim).toBeUndefined();
    await store.save({ ...original, workflow: reversed(original.workflow) as AgentWorkflow });
    const response = await post(server, route, { checkpointId, metadata: { workflowResumes: { answer: true } } });
    expect(response.status).toBe(200);
    expect((await response.json()).status).toBe("succeeded");
  });

  it("reports a transient claim-store failure as retryable storage failure, not conflict", async () => {
    const base = new InMemoryWorkflowRunStore();
    let unavailable = true;
    const store: WorkflowRunStore = {
      save: base.save.bind(base), get: base.get.bind(base), list: base.list.bind(base),
      saveIf: (id, build) => { if (unavailable) throw new Error("store temporarily unavailable"); return base.saveIf(id, build); }
    };
    const { server, route, checkpointId } = await setup(store);
    const response = await post(server, route, { checkpointId });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "storage_unavailable", details: { retryable: true } } });
    unavailable = false;
    expect((await post(server, route, { checkpointId })).status).toBe(200);
    expect((await post(server, route, { checkpointId })).status).toBe(409);
  });

  it("retains a claim after a store commits and then throws, without executing or leaking its marker", async () => {
    const base = new InMemoryWorkflowRunStore();
    let throwAfterCommit = true;
    const store: WorkflowRunStore = {
      save: base.save.bind(base), get: base.get.bind(base), list: base.list.bind(base),
      saveIf: async (id, build) => {
        const result = await base.saveIf(id, build);
        if (throwAfterCommit) { throwAfterCommit = false; throw new Error("acknowledgement lost"); }
        return result;
      }
    };
    const { server, parked, route, checkpointId } = await setup(store);
    const original = (await base.get(parked.id))!;
    const response = await post(server, route, { checkpointId });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "storage_unavailable", details: { outcome: "unknown" } } });
    const claimed = (await base.get(parked.id))!;
    expect(claimed.metadata?.workflowRunClaim).toBeDefined();
    expect(claimed.streamEvents).toEqual(original.streamEvents);
    expect(claimed.run).toEqual(original.run);
    expect((await post(server, route, { checkpointId })).status).toBe(409);
    const publicRecord = await fetch(`${server.url}/studio/v1/runs/${parked.id}`).then((r) => r.json());
    expect(JSON.stringify(publicRecord)).not.toContain("workflowRunClaim");
    expect((await base.get(parked.id))?.metadata?.workflowRunClaim).toBeDefined();
  });

  it.each([true, "save", {}, null])("does not advertise or invoke non-callable saveIf: %j", async (saveIf) => {
    const base = new InMemoryWorkflowRunStore();
    const store = { save: base.save.bind(base), get: base.get.bind(base), list: base.list.bind(base), saveIf } as unknown as WorkflowRunStore;
    const { server, route, checkpointId } = await setup(store);
    if (server.manifest === undefined) throw new Error("Expected workflow manifest");
    expect(server.manifest.capabilities.resume).toBe(false);
    expect((await fetch(server.url + "/studio/v1/info").then((r) => r.json())).capabilities).not.toContain("resume");
    const response = await post(server, route, { checkpointId });
    expect(response.status).toBe(409);
    expect((await response.json()).error.message).toContain("atomic saveIf");
  });
});
