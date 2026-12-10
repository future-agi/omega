// A run's configurable may carry values the host copied from the request: they reach the bridge child, never the run record.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JsonObject } from "@omega/core";
import { afterEach, expect, it } from "vitest";
import { ambientBridgeConfigurable, withBridgeConfigurable } from "./ambient-configurable.js";
import { BridgeClient } from "./client.js";
import { executeBridgeRun } from "./events.js";
import { bridgeWorkflow } from "./kind.js";
import { BRIDGE_PROTOCOL, parseDescription } from "./protocol.js";
import { BridgeThreadStore } from "./thread-state.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function harness(framework = "langgraph") {
  const entry = parseDescription({ protocol: BRIDGE_PROTOCOL, agent: { language: "python", version: "3.12.3" }, entries: [{ id: "graph", framework, state: "native" }] }).entries[0]!;
  const root = mkdtempSync(path.join(tmpdir(), "ambient-configurable-")); roots.push(root);
  const requests: Record<string, unknown>[] = [];
  const client = new BridgeClient({ port: 1, token: "ambient-test-only" }, async (_url, init) => {
    requests.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return new Response('event: final\ndata: {"output":"ok"}\n\n', { headers: { "content-type": "text/event-stream" } });
  });
  const threads = new BridgeThreadStore(root, entry.id);
  return { requests, run: (metadata?: JsonObject) => executeBridgeRun(
    { entry, client, threads, hidden: [], lastLine: () => "" }, bridgeWorkflow(entry), { untouched: true },
    { sessionId: "host-thread", ...(metadata === undefined ? {} : { metadata }) }) };
}

it("hands the ambient values to a LangGraph run as its configurable", async () => {
  const h = harness();
  await withBridgeConfigurable({ "x-user-tier": "gold" }, () => h.run());
  expect(h.requests[0]).toHaveProperty("configurable", { "x-user-tier": "gold" });
});
it("lets an explicit metadata.configurable win over an ambient value of the same name", async () => {
  const h = harness();
  await withBridgeConfigurable({ "x-user-tier": "gold", "x-region": "eu" }, () => h.run({ configurable: { "x-user-tier": "explicit" } }));
  expect(h.requests[0]).toHaveProperty("configurable", { "x-user-tier": "explicit", "x-region": "eu" });
});
it("sends no configurable without ambient values, and none outside the call", async () => {
  const h = harness();
  await h.run();
  await withBridgeConfigurable({ "x-user-tier": "gold" }, async () => undefined);
  expect(ambientBridgeConfigurable()).toBeUndefined();
  expect(h.requests[0]).not.toHaveProperty("configurable");
});
it("keeps ambient values out of a non-LangGraph bridge entry", async () => {
  const h = harness("other");
  await withBridgeConfigurable({ "x-user-tier": "gold" }, () => h.run());
  expect(h.requests[0]).not.toHaveProperty("configurable");
});
