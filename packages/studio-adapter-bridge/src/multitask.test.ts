// Wire seams only: real bridge runner/client/store, fake transport, no SDK claim.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JsonObject } from "@omega/core";
import { afterEach, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import { executeBridgeRun } from "./events.js";
import { bridgeWorkflow } from "./kind.js";
import { parseDescription } from "./protocol.js";
import { BridgeThreadStore } from "./thread-state.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function harness() {
  const entry = parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" },
    entries: [{ id: "graph", framework: "langgraph", state: "native" }] }).entries[0]!;
  const root = mkdtempSync(path.join(tmpdir(), "bridge-multitask-")); roots.push(root);
  const requests: Record<string, unknown>[] = [];
  const client = new BridgeClient({ port: 1, token: "multitask-test-only" }, async (_url, init) => {
    requests.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return new Response('event: final\ndata: {"output":"ok"}\n\n', { headers: { "content-type": "text/event-stream" } });
  });
  const threads = new BridgeThreadStore(root, entry.id);
  return { requests, threads, run: (metadata?: JsonObject) => executeBridgeRun(
    { entry, client, threads, hidden: [], lastLine: () => "" }, bridgeWorkflow(entry), { untouched: true },
    { sessionId: "host-thread", ...(metadata === undefined ? {} : { metadata }) }
  ) };
}

it("G9-WIRE-INTERRUPT forwards the explicit strategy without changing thread or input", async () => {
  const h = harness();
  await expect(h.run({ multitaskStrategy: "interrupt" })).resolves.toMatchObject({ status: "succeeded" });
  expect(h.requests).toHaveLength(1);
  expect(h.requests[0]).toMatchObject({ multitaskStrategy: "interrupt", threadId: "host-thread", input: { untouched: true } });
});

it("G7-G9-WIRE forwards configurable and interrupt strategy together", async () => {
  const h = harness();
  const configurable = { user_id: "fixture-user", options: { thread_id: "business-data" } };
  await expect(h.run({ configurable, multitaskStrategy: "interrupt" })).resolves.toMatchObject({ status: "succeeded" });
  expect(h.requests[0]).toMatchObject({ configurable, multitaskStrategy: "interrupt", threadId: "host-thread" });
  expect(h.requests[0]).not.toHaveProperty("context");
});

it("G9-WIRE-REJECT forwards an explicit reject", async () => {
  const h = harness(); await h.run({ multitaskStrategy: "reject" });
  expect(h.requests[0]).toHaveProperty("multitaskStrategy", "reject");
});

it("G9-WIRE-INVALID refuses unsupported strategies before transport or state mutation", async () => {
  for (const multitaskStrategy of ["enqueue", "rollback", "invalid", null, false, {}]) {
    const h = harness();
    await expect(h.run({ multitaskStrategy })).rejects.toMatchObject({ status: 422 });
    expect(h.requests).toEqual([]);
    expect(h.threads.read("host-thread")).toBeUndefined();
  }
});

it("G9-WIRE-DEFAULT leaves settings-free requests backward compatible", async () => {
  const h = harness(); expect((await h.run()).status).toBe("succeeded");
  expect(h.requests[0]).not.toHaveProperty("multitaskStrategy");
  expect(h.threads.read("host-thread")?.revision).toBe(1);
});
