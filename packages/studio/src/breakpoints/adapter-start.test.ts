import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { BridgeClient, BridgeThreadStore, bridgeEntryKind, type BridgeDescribedEntry } from "@omega/studio-adapter-bridge";
import { omegaAgentEntry, omegaAgentEntryKind } from "@omega/studio-adapter-omega-agents";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), "studio-adapter-breakpoints-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  // Real adapter wrappers (including their synthetic 'agent' node), but no child process or provider.
  const send = vi.fn(async () => { throw new Error("unexpected bridge dispatch"); });
  const create = vi.fn(async () => { throw new Error("unexpected agent dispatch"); });
  const graph: BridgeDescribedEntry = { id: "graph", label: "Graph", framework: "langgraph", state: "native",
    streams: ["update"], interrupts: true, requiredEnv: [] };
  const server = await startStudioServer({ devStore, project: { root, name: "Adapters", source: "manifest", secretValues: [], entries: [
    { id: "graph", kind: "bridge", label: "Graph", framework: "langgraph", state: "native", source: { module: "bridge", export: null },
      body: bridgeEntryKind.load({ omegaBridgeEntry: true, entry: graph, client: new BridgeClient({ port: 1, token: "fixture-only" }, send),
        threads: new BridgeThreadStore(path.join(root, "bridge"), "graph"), hidden: [], lastLine: () => "" }) },
    { id: "helper", kind: "omega-agent", label: "Helper", source: { module: "helper.ts", export: "helper" },
      body: omegaAgentEntryKind.load(omegaAgentEntry({ id: "helper", name: "Helper", create })) }
  ] } });
  cleanups.push(() => server.close());
  return { server, devStore, send, create };
}

for (const [adapter, entry] of [["bridge", "graph"], ["Omega Agent", "helper"]] as const) {
  for (const mode of ["queued", "immediate"] as const) {
    it(`refuses ${mode} ${adapter} breakpoints before run admission`, async () => {
      const { server, devStore, send, create } = await setup();
      const response = await fetch(`${server.url}/studio/v1/runs`, { method: "POST",
        headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json",
          ...(mode === "queued" ? { prefer: "respond-async" } : {}) },
        body: JSON.stringify({ entry, input: { note: "start" }, ...(mode === "queued" ? { afterSeconds: 60 } : {}),
          breakpoints: { after: ["agent"] } }) });
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({ error: { code: "breakpoint_unknown_node",
        message: "This agent run has no step where Studio can pause at agent.", details: { reason: "breakpoint_unknown_node", nodeId: "agent" } } });
      expect(devStore.index.list()).toEqual([]);
      expect(await devStore.runs.list()).toEqual([]);
      expect(server.ownedQueuedRunCount).toBe(0);
      expect(send).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    });
  }
}
