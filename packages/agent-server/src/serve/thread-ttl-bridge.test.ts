// Deterministic bridge transport, real Studio HTTP/SQLite and the serve TTL sweeper; no providers.
// Moved from packages/studio (R30-TTL): Studio must not import agent-server source, and agent-server
// already depends on @omega/studio, so the serve TTL case lives with the sweeper it exercises.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { startStudioServer, StudioDevStore } from "@omega/studio";
import { StudioClient } from "@omega/studio-protocol/client";
import { BridgeClient, BridgeThreadStore, bridgeDataRoot, bridgeEntryKind } from "@omega/studio-adapter-bridge";
import { serveThreadTtl } from "./thread-ttl.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.unstubAllEnvs(); });

async function setup() {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const root = await mkdtemp(path.join(tmpdir(), "thread-ttl-bridge-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const threads = new BridgeThreadStore(bridgeDataRoot(root, process.env), "native");
  const calls: { url: string }[] = [];
  const client = new BridgeClient({ port: 1, token: "local-fixture" }, async (url, init) => {
    if (url.endsWith("/cancel")) return Response.json({ status: "cancelled" });
    if (init.method === "DELETE") { calls.push({ url }); return Response.json({ status: "forgotten" }); }
    return new Response('event: final\ndata: {"output":"ok"}\n\n', { headers: { "content-type": "text/event-stream" } });
  });
  const workflow: AgentWorkflow = { id: "plain", name: "Plain", entryNodeIds: ["input"], outputNodeId: "output",
    nodes: [{ id: "input", kind: "input" }, { id: "output", kind: "output" }], edges: [{ id: "edge", source: "input", target: "output" }] };
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const server = await startStudioServer({ devStore, identity: { mode: "serve", deployment: null, authHandlers: false },
    project: { name: "Cleanup", root, source: "manifest", secretValues: [], entries: [
      { id: "native", kind: "bridge", label: "Native", source: { module: "./fixture", export: "native" }, body: bridgeEntryKind.load({
        omegaBridgeEntry: true, entry: { id: "native", label: "Native", state: "native", framework: "langgraph", streams: [], interrupts: false, requiredEnv: [] },
        client, threads, hidden: [], lastLine: () => ""
      }) },
      { id: "plain", kind: "workflow", label: "Plain", source: { module: "./fixture", export: "plain" },
        body: { workflow, agents: [], tools: [], fixture: { workflow } } }
    ] } });
  cleanups.push(() => server.close());
  return { api: new StudioClient({ baseUrl: server.url, token: server.token }), calls, devStore, server };
}

it("R30-TTL expires bridge and Omega workflow threads but calls native cleanup only for bridge", async () => {
  const s = await setup();
  const bridge = await s.api.createThread({ entryId: "native", ttl: { strategy: "delete", ttlMinutes: 1 } });
  const plain = await s.api.createThread({ entryId: "plain", ttl: { strategy: "delete", ttlMinutes: 1 } });
  const sibling = await s.api.createThread({ entryId: "native" });
  const sweeper = serveThreadTtl({ devStore: s.devStore, upstream: s.server, config: undefined,
    timing: { tickMs: 5, clock: () => Date.now() + 120_000 } });
  try {
    await expect.poll(() => s.devStore.threads.get(bridge.id)).toBeUndefined();
    await expect.poll(() => s.devStore.threads.get(plain.id)).toBeUndefined();
    expect(s.calls.map(call => call.url)).toEqual([`http://127.0.0.1:1/omega-bridge/v1/threads/${bridge.id}`]);
    expect(s.devStore.threads.get(sibling.id)).toBeDefined();
  } finally { await sweeper.stop(); }
});
