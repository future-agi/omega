// The guard's mode, threshold, reason, metadata and pendingReason; and that a grant lets it through.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main, signOff } from "./guarded-tool.ts";

const MODEL = "openai:gpt-4o-mini";
const recorded = (id: string) => [
  replyExchange(MODEL, { id: `${id}a`, toolCalls: [{ id: "call_01", name: "export_data", arguments: { table: "customers" } }] }),
  replyExchange(MODEL, { id: `${id}b`, text: "Done." })
];

test("the default mode asks for a grant only where the approval gate would: medium risk runs at 'high'", async () => {
  const { result } = await withReplay({ exchanges: recorded("01") }, () => main({}));
  assert.deepEqual(result.result.toolResults[0]!.content, { table: "customers", rows: 1200 });
  assert.deepEqual(await result.controller.store.listRequests(), []);
});

test("approvalRiskThreshold: 'medium' makes the guard ask; the call fails as a tool error the model reads", async () => {
  const { result, requests } = await withReplay({ exchanges: recorded("02") }, () => main({ approvalRiskThreshold: "medium" }));
  const [queued] = await result.controller.store.listRequests({ status: "pending" });
  assert.equal(result.result.toolResults[0]!.ok, false);
  assert.equal(result.result.toolResults[0]!.error, `Tool permission grant required; queued request ${queued!.id}.`);
  assert.equal(requests[1]!.view.toolResults[0]!.output, `{"ok":false,"error":"Tool permission grant required; queued request ${queued!.id}."}`);
  assert.deepEqual(queued!.metadata, { permissionGuard: true });
});

test("all-permissions asks whenever permissions are declared, with your reason, metadata and pendingReason", async () => {
  const first = await withReplay({ exchanges: recorded("03") }, () => main(signOff));
  const [queued] = await first.result.controller.store.listRequests({ status: "pending" });
  assert.equal(first.result.result.toolResults[0]!.error, "Waiting for the data-protection officer.");
  assert.equal(queued!.reason, "Exports need a data-protection sign-off.");
  assert.deepEqual(queued!.metadata, { team: "dpo", permissionGuard: true });

  await first.result.controller.approve(queued!.id);
  const second = await withReplay({ exchanges: recorded("04") }, () => main(signOff, first.result.controller));
  assert.deepEqual(second.result.result.toolResults[0]!.content, { table: "customers", rows: 1200 });
});
