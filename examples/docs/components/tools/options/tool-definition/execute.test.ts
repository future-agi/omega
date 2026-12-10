// execute gets the validated arguments plus the call id, and a context carrying the run's identity
// and its abort signal.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolExecutionContext } from "@omega/core";
import { replyExchange, withReplay } from "@omega/core/testing";
import { lookupAccount, main } from "./execute.ts";

const MODEL = "openai:gpt-4o-mini";
const RECORDED = [
  replyExchange(MODEL, { id: "01", toolCalls: [{ id: "call_01", name: "lookup_account", arguments: { field: "plan" } }] }),
  replyExchange(MODEL, { id: "02", text: "You are on the team plan." })
];

test("the context carries the run's identity, metadata, agent and signal", async (t) => {
  const seen: { input: Record<string, unknown>; context: ToolExecutionContext }[] = [];
  const original = lookupAccount.execute;
  t.mock.method(lookupAccount, "execute", (input: { field: string }, context: ToolExecutionContext) => {
    seen.push({ input, context });
    return original(input, context);
  });
  const controller = new AbortController();
  const { result } = await withReplay({ exchanges: RECORDED }, () => main(controller.signal));

  assert.deepEqual(result.toolResults[0]!.content, {
    field: "plan",
    userId: "user-42",
    workspaceId: "acme",
    sessionId: "session-7",
    agentId: "account-helper",
    channel: "web",
    value: "team"
  });
  assert.equal(seen[0]!.context.traceId, result.traceId, "the run's trace id");
  assert.equal(typeof seen[0]!.context.runId, "string");
  assert.deepEqual(seen[0]!.context.metadata, { channel: "web" });
  assert.deepEqual({ ...seen[0]!.input }, { field: "plan", callId: "call_01" }, "the arguments plus the call id");
  assert.equal(seen[0]!.context.signal, controller.signal);
  assert.equal(typeof seen[0]!.context.sandbox.run, "function");
  assert.equal(typeof seen[0]!.context.remember, "function");
  assert.equal(typeof seen[0]!.context.learn, "function");
  assert.equal(typeof seen[0]!.context.emitMedia, "function");
});

test("aborting the run while the tool runs reaches the body through context.signal; the run rejects", async (t) => {
  const controller = new AbortController();
  const original = lookupAccount.execute;
  let bodyError: unknown;
  t.mock.method(lookupAccount, "execute", async (input: { field: string }, context: ToolExecutionContext) => {
    controller.abort(); // the caller stops the run while this call is in flight
    try {
      return await original(input, context);
    } catch (error) {
      bodyError = error;
      throw error;
    }
  });
  await assert.rejects(withReplay({ exchanges: RECORDED.slice(0, 1) }, () => main(controller.signal)));
  assert.equal((bodyError as Error).name, "AbortError");
});
