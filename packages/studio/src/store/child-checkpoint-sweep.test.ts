// Retention also sweeps the child checkpoint rows no run can reach: a link or an entry written for a run that was deleted (an attempt
// that kept writing), or a link written before the child's entry existed. Rows a live run holds stay. No model, no network.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { StudioDevStore } from "./dev-store.js";

const DAY = 24 * 60 * 60 * 1000;
const echo: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "e", source: "input", target: "final" }]
};
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

async function open() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-child-sweep-"));
  dirs.push(dir);
  const location = path.join(dir, "studio.sqlite");
  const store = await StudioDevStore.open({ location, clock: () => new Date(Date.now() + 40 * DAY) });
  const at = new Date().toISOString();
  store.index.start({
    id: "run-live", workflowId: "echo", traceId: "t", executionId: "x", createdAt: at, startedAt: at, workflow: echo, input: { input: 0 }, steps: [], checkpoints: []
  } as never, { pid: process.pid, server: "live", attempt: "a1" });
  return store;
}
const entry = (childRunId: string, parentRunId: string) => ({ childRunId, workflowId: "w", parentRunId, nodeId: "kid", checkpoints: [] });

describe("retention's sweep of child checkpoint rows", () => {
  it("removes entries and links no run reaches, and keeps what a live run holds", async () => {
    const store = await open();
    try {
      const c = store.childCheckpoints;
      // Held by the live run: an entry under it, a link from it, and a grandchild below the entry.
      await c.recordChild(entry("held", "run-live"));
      await c.recordChild(entry("held-below", "held"));
      await c.linkCheckpoints("run-live", [{ checkpointId: "k1", links: [{ nodeId: "kid", childRunId: "held" }] }]);
      // Written for a run that is gone: an attempt kept writing after its run was deleted.
      await c.recordChild(entry("orphan", "ghost-run"));
      await c.recordChild(entry("orphan-below", "orphan"));
      await c.linkCheckpoints("ghost-run", [{ checkpointId: "g1", links: [{ nodeId: "kid", childRunId: "orphan" }] }]);
      // A link written before the child's entry existed, from a run that is gone.
      await c.linkCheckpoints("ghost-two", [{ checkpointId: "g2", links: [{ nodeId: "kid", childRunId: "never-recorded" }] }]);
      expect(await c.size()).toBe(4);
      store.applyRetention();
      expect(await c.size()).toBe(2);
      expect(await c.childRunId("run-live", "k1", "kid")).toBe("held");
      expect(await c.childRunId("ghost-run", "g1", "kid")).toBeUndefined();
      expect(await c.childRunId("ghost-two", "g2", "kid")).toBeUndefined();
      const links = store.sqlite.prepare("SELECT parent_run_id FROM omega_child_checkpoint_links").all() as Array<{ parent_run_id: string }>;
      expect(links.map((row) => row.parent_run_id)).toEqual(["run-live"]);
    } finally { store.close(); }
  });

  it("keeps a child that a live run's saved record names, though it hangs under an id no run carries (an older store's attempt)", async () => {
    const store = await open();
    try {
      await store.childCheckpoints.recordChild(entry("named-child", "attempt-id-from-an-older-store"));
      store.sqlite.prepare("UPDATE studio_runs SET steps_json = ? WHERE id = ?").run(JSON.stringify([{ nodeId: "kid", childRuns: [{ runId: "named-child" }] }]), "run-live");
      store.applyRetention();
      expect(await store.childCheckpoints.size()).toBe(1);
    } finally { store.close(); }
  });
});
