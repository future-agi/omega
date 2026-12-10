// erase_incomplete: threads. A thread that refuses deletion (the delete path is replaced by a test double that throws) makes the
// erase answer the fixed 500 with the typed store token, keep every record, echo nothing, and a retry completes once the double
// allows it. The host database erase has already run by then, and is idempotent on the retry.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { StudioClient } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";
import type { StudioProject } from "./project/types.js";

const control = vi.hoisted(() => ({ refuse: new Set<string>() }));
vi.mock("./routes/threads.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./routes/threads.js")>();
  return {
    ...original,
    removeThread: async (...args: Parameters<typeof original.removeThread>) => {
      if (control.refuse.has(args[1])) throw new Error(`private-thread-detail ${args[1]}`);
      return original.removeThread(...args);
    }
  };
});

const echo: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "e", source: "input", target: "final" }]
};
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { control.refuse.clear(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function start(): Promise<{ server: StudioServerHandle; client: StudioClient; dir: string }> {
  const dir = mkdtempSync(path.join(tmpdir(), "studio-erase-threads-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const project: StudioProject = {
    name: "erase-threads", root: dir, source: "manifest", secretValues: [],
    entries: [{ id: "echo", kind: "workflow", label: "Echo", source: { module: "./fixture.ts", export: "workflow" }, body: { workflow: echo, agents: [], tools: [], fixture: { workflow: echo, runnerOptions: {} } } }]
  };
  const server = await startStudioServer({ project, devStore, identity: { mode: "serve", deployment: { name: "dep-a", revision: 1 }, authHandlers: false } });
  cleanups.push(async () => { await server.close(); devStore.close(); rmSync(dir, { recursive: true, force: true }); });
  return { server, dir, client: new StudioClient({ baseUrl: server.url, token: server.token }) };
}
const erase = (f: { server: StudioServerHandle }) => fetch(`${f.server.url}/studio/v1/deployments/dep-a/data`, { method: "DELETE", headers: { authorization: `Bearer ${f.server.token}` } });

describe("erase_incomplete: threads", () => {
  it("ERASE-THREADS-REFUSAL-IS-TYPED-KEPT-AND-RETRY-COMPLETES: fixed 500 with store 'threads', records kept, nothing echoed, then 200", async () => {
    const f = await start();
    const keep = await f.client.createThread({ entryId: "echo" }), other = await f.client.createThread({ entryId: "echo" });
    control.refuse.add(keep.id);
    const refused = await erase(f);
    expect(refused.status).toBe(500);
    const body = await refused.text();
    expect(JSON.parse(body)).toEqual({ error: { code: "erase_incomplete", message: "erase_incomplete: threads", details: { store: "threads" } } });
    for (const secret of [keep.id, other.id, "private-thread-detail", f.dir]) expect(body).not.toContain(secret);
    expect((await f.client.getThread(keep.id)).id).toBe(keep.id);
    await expect(f.client.getThread(other.id)).rejects.toMatchObject({ code: "thread_not_found" });
    control.refuse.clear();
    const retried = await erase(f);
    expect(retried.status).toBe(200);
    expect(await retried.json()).toEqual({ deploymentId: "dep-a", threadsDeleted: 1, threadsKept: 0, bridgePostgres: "not_configured" });
    await expect(f.client.getThread(keep.id)).rejects.toMatchObject({ code: "thread_not_found" });
  }, 60_000);
});
