// The context: the run's ids, the agent, identity, metadata, the sandbox, the run's signal and the
// memory and learning hooks; remember() writes to the runtime's store and shows on memoriesWritten.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./tool-context.ts";
import { RECORDED, main as noKey } from "./tool-context-no-key.ts";

test("a tool sees the run's context and can write memory through it", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: RECORDED }, main);
  assert.deepEqual(result.toolResults[0]?.content, {
    runId: "run_",
    traceId: "trace_",
    agent: "concierge",
    sessionId: "trip-9",
    userId: "user-7",
    orgId: "acme",
    workspaceId: "travel",
    metadata: { channel: "web" },
    sandbox: "none",
    signal: true,
    emitMedia: "function",
    learn: "function",
    remembered: "window seats"
  });
  assert.deepEqual(result.memoriesWritten.map((m) => [m.scope, m.ownerId, m.content]), [["user", "user-7", "window seats"]]);
});

test("the no-key runner prints each field", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.equal(log.mock.calls.length, 14);
  assert.equal(log.mock.calls.at(-1)!.arguments[0], "written      window seats");
});
