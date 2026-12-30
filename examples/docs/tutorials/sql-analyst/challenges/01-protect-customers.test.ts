// Challenge 1's solution: a write to customers is refused before any person is asked, the model
// reads why, and the table is unchanged; a write elsewhere still goes to the person.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { ToolApprovalHandler, ToolApprovalRequest } from "@future-agi/omega-core";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange, withReplay } from "@future-agi/omega-core/testing";
import { createShop } from "../shop.ts";
import { main, protectCustomers } from "./01-protect-customers.ts";

const RENAME = "UPDATE customers SET name = 'Katherine G. Johnson' WHERE id = 4";
const REASON = "Customer records change in the CRM.";

test("a write to customers is refused without asking; the model reads the reason", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = mkdtempSync(join(tmpdir(), "omega-sql-challenge-1-"));
  const asked: ToolApprovalRequest[] = [];
  try {
    const db = createShop(join(dir, "shop.sqlite"));
    const { result } = await withReplay({
      exchanges: [
        replyExchange(MODELS.openai, {
          id: "01",
          toolCalls: [{ id: "call_01", name: "run_write", arguments: { sql: RENAME, why: "The customer asked." } }]
        }),
        replyExchange(MODELS.openai, { id: "02", text: "Customer names change in the CRM." }, {
          toolResultIncludes: [`"reason":"${REASON}"`]
        })
      ]
    }, () => main(undefined, { db, approveTool: (request) => { asked.push(request); return { approved: true }; } }));
    assert.equal(asked.length, 0, "the person was never asked");
    assert.equal(result.toolResults[0]!.ok, false);
    const connection = new DatabaseSync(db, { readOnly: true });
    assert.equal(connection.prepare("SELECT name FROM customers WHERE id = 4").get()?.name, "Katherine Johnson");
    connection.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a write to another table still goes to the person", async () => {
  const asked: string[] = [];
  const handler = protectCustomers((request) => {
    asked.push(String(request.arguments.sql));
    return { approved: true };
  });
  const request = (sql: string): ToolApprovalRequest => ({
    id: "approval_1", toolName: "run_write", callId: "call_1", arguments: { sql, why: "test" }, reason: "test"
  });
  const context = {} as Parameters<ToolApprovalHandler>[1]; // the handler passes it on unread
  const orders = await handler(request("UPDATE orders SET status = 'refunded' WHERE id = 1003"), context);
  assert.deepEqual(orders, { approved: true });
  assert.equal((await handler(request("delete from Customers where id = 2"), context)).approved, false);
  assert.deepEqual(asked, ["UPDATE orders SET status = 'refunded' WHERE id = 1003"]);
});
