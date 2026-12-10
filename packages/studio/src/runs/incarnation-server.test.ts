// A serving replica under lease liveness (A7): its server stamps its incarnation on the owners it creates, registers its
// replica lease and renews it while it serves, and revokes it on close. Function models are deterministic fixtures.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, workflowEdge } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { runtimeKey } from "../store/revision-ownership.js";
import { recoverInterruptedRuns } from "./interrupted-recovery.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serve(runtimeLeaseLiveness: boolean) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-incarnation-server-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const reached = new Promise<void>((resolve) => { entered = resolve; });
  const model = functionModel({ id: "incarnation-model", respond: async () => { entered(); await held; return "done"; } });
  const worker = agent({ id: "worker", name: "Worker", model: model.id, instructions: "Work.", memory: false });
  const definition = defineWorkflow({
    id: "incarnation-flow", name: "Incarnation flow",
    steps: [inputStep("input"), agentStep("work", worker), outputStep("final")],
    edges: [workflowEdge("input", "work"), workflowEdge("work", "final")]
  });
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  const entry: StudioProjectEntry = {
    id: definition.workflow.id, kind: "workflow", label: "Incarnation flow", source: { module: "./flow.ts", export: "workflow" },
    body: { workflow: definition.workflow, agents: [], tools: [], fixture: { workflow: definition.workflow, app, definition } }
  };
  const project: StudioProject = { name: "incarnation-test", root: dir, source: "manifest", secretValues: [], entries: [entry] };
  const location = path.join(dir, "studio.sqlite");
  const devStore = await StudioDevStore.open({ location, runtimeLeaseLiveness });
  const peer = await StudioDevStore.open({ location, runtimeLeaseLiveness });
  cleanups.push(() => { peer.close(); devStore.close(); });
  const server = await startStudioServer({ project, devStore, replicaLeaseMs: 1_000 });
  cleanups.push(() => server.close().catch(() => undefined), release);
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  return { client, devStore, peer, entry, reached, release };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("a serving replica under lease liveness", { timeout: 20_000 }, () => {
  it("a server owner stamps its incarnation and renews its replica lease while it serves, and an ended lease lets a peer recover its run", async () => {
    const fixture = await serve(true);
    const run = await fixture.client.run({ input: "go" }, { background: true });
    await fixture.reached;
    const owner = fixture.devStore.index.get(run.id)?.owner;
    expect(owner?.incarnation).toBeDefined();
    const serving = owner!.incarnation!;
    // The lease is 1s: still live after 1.8s only because the server renews it (at a third of its length).
    await sleep(1_800);
    expect(await fixture.devStore.runStore.index.leases?.isLive(serving)).toBe(true);
    // A live lease keeps the run, although a same-process PID probe cannot tell (this server is live here either way).
    expect(await recoverInterruptedRuns(fixture.peer.runStore.index)).toEqual([]);
    const row = fixture.devStore.sqlite.prepare("SELECT sequence FROM studio_runtime_leases WHERE identity = ?").get(runtimeKey(serving));
    fixture.devStore.index.revisionOwnership.revoke(serving, Number(row!.sequence));
    expect(await recoverInterruptedRuns(fixture.peer.runStore.index)).toEqual([run.id]);
  });

  it("the incarnation never reaches a public run view", async () => {
    const fixture = await serve(true);
    const run = await fixture.client.run({ input: "go" }, { background: true });
    await fixture.reached;
    const serving = fixture.devStore.index.get(run.id)!.owner!.incarnation!;
    expect(JSON.stringify(await fixture.client.getRun(run.id))).not.toContain(serving.incarnation);
  });

  it("flag off: owners carry no incarnation and no lease is registered", async () => {
    const fixture = await serve(false);
    const run = await fixture.client.run({ input: "go" }, { background: true });
    await fixture.reached;
    expect(fixture.devStore.index.get(run.id)?.owner?.incarnation).toBeUndefined();
    expect(fixture.devStore.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_runtime_leases").get()?.n).toBe(0);
  });
});
