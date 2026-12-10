// CreateSyscallTableOptions: a policy role grants what `grantsFor` does not, the injected clock stamps
// every ledger entry, and `recordUnprivileged` adds an entry for the tool that declares nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer, callTools } from "../../replies.ts";
import { main } from "./table.ts";

const exchanges = () => [
  callTools([
    { id: "call_01", name: "lookup_order", arguments: { orderId: "A-1042" } },
    { id: "call_02", name: "email_customer", arguments: { text: "Order A-1042 has shipped." } }
  ]),
  answer("I emailed the customer: order A-1042 has shipped.", "02")
];

test("the notifier role grants send on network; every entry carries the injected time", async () => {
  const { result } = await withReplay({ exchanges: exchanges() }, () => main());

  assert.deepEqual(
    result.result.toolResults.map((toolResult) => [toolResult.name, toolResult.ok]),
    [["lookup_order", true], ["email_customer", true]],
    "grantsFor grants nothing, but the policy role covers email_customer"
  );
  assert.deepEqual(result.ledger, [
    "2026-09-25T09:00:00.000Z allow send on network for email_customer (notifier)",
    "2026-09-25T09:00:00.000Z allow invoke on tool for lookup_order (tool-invocation)"
  ]);
});

test("without recordUnprivileged, the tool that declares nothing leaves no entry", async () => {
  const { result } = await withReplay({ exchanges: exchanges() }, () => main(false));

  assert.ok(result.result.toolResults.every((toolResult) => toolResult.ok));
  assert.deepEqual(result.ledger, [
    "2026-09-25T09:00:00.000Z allow send on network for email_customer (notifier)"
  ]);
});
