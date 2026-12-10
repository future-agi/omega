// `syscallTable` + `syscallPrincipal`: an ungranted capability blocks the tool before it runs, the
// model reads why, and every decision is in the audit ledger. With no principal nothing is checked.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer, callTools } from "../../replies.ts";
import { main } from "./syscall-table.ts";

const bothTools = callTools([
  { id: "call_01", name: "read_ticket", arguments: { ticketId: "T-42" } },
  { id: "call_02", name: "post_webhook", arguments: { text: "T-42: checkout 502" } }
]);

test("a granted capability runs; an ungranted one is denied before execute and recorded", async () => {
  const exchanges = [bothTools, answer("I read T-42, but I may not notify on-call.", "02")];
  const { result, requests } = await withReplay({ exchanges }, () => main());

  const [read, post] = result.result.toolResults;
  assert.equal(read!.ok, true, "document read is granted, so read_ticket runs");
  assert.equal(post!.ok, false);
  assert.deepEqual(result.posted, [], "post_webhook never executed");
  const reason =
    "capability 'send' on surface 'network' (requirement 'network.send') is not granted to principal 'agent:support-desk'.";
  assert.equal(post!.error, reason);
  assert.equal(
    requests[1]!.view.toolResults.find((r) => r.callId === "call_02")!.output,
    JSON.stringify({ error: "syscall denied", reason }),
    "the model reads a blocked tool result with the reason"
  );
  assert.deepEqual(result.ledger, [
    "deny send on network for post_webhook",
    "allow read on document for read_ticket"
  ], "list() returns the newest entry first");
  assert.deepEqual(result.chain, { ok: true, length: 2 }, "the ledger is an intact hash chain");
});

test("with a table but no principal, no call is checked or recorded", async () => {
  const exchanges = [bothTools, answer("Done.", "02")];
  const { result } = await withReplay({ exchanges }, () => main(false));
  assert.ok(result.result.toolResults.every((toolResult) => toolResult.ok));
  assert.deepEqual(result.posted, ["T-42: checkout 502"]);
  assert.deepEqual(result.ledger, []);
});
