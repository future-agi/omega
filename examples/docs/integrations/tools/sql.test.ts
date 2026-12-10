// The SQL tools against a real in-memory node:sqlite database; the model's turns are replayed, so
// the test needs no key and no network.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.js";
import { createSqlTools } from "@omega/core";
import { closeOrder, main, openReadOnly, ordersDatabase, sqliteClient } from "./sql.js";

const count = { sql: "SELECT count(*) AS open FROM orders WHERE status = 'open'" };
const close = { sql: "UPDATE orders SET status = 'shipped' WHERE id = 3" };
const status = (db: ReturnType<typeof ordersDatabase>) =>
  db.prepare("SELECT status FROM orders WHERE id = 3").get() as { status: string };

test("the agent answers from a read-only query", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [
    replyExchange(MODELS.openai, { toolCalls: [{ id: "call_1", name: "sql_run_query", arguments: count }] }),
    replyExchange(MODELS.openai, { text: "3 orders are still open.", id: "02" }),
  ] }, () => main());
  assert.equal(result.content, "3 orders are still open.");
  assert.deepEqual(requests[0]!.view.tools, ["sql_list_tables", "sql_describe_table", "sql_run_query"]);
  assert.deepEqual(JSON.parse(requests[1]!.view.toolResults[0]!.output), {
    columns: ["open"], rows: [[3]], rowCount: 1, truncated: false,
  });
});

test("a write the model slips into run_query is refused before it reaches the database", async (t) => {
  t.mock.method(console, "log", () => {});
  const db = ordersDatabase();
  const sneaky = { sql: "SELECT 1; UPDATE orders SET status = 'shipped'" };
  const { requests } = await withReplay({ exchanges: [
    replyExchange(MODELS.openai, { toolCalls: [{ id: "call_1", name: "sql_run_query", arguments: sneaky }] }),
    replyExchange(MODELS.openai, { text: "I can only read.", id: "02" }),
  ] }, () => main(db));
  assert.match(requests[1]!.view.toolResults[0]!.output, /read_only_violation/);
  assert.equal(status(db).status, "open");
});

for (const approved of [false, true]) {
  test(`execute_statement runs only when the handler approves (approved: ${approved})`, async () => {
    const db = ordersDatabase();
    const asked: string[] = [];
    const { result, requests } = await withReplay({ exchanges: [
      replyExchange(MODELS.openai, { toolCalls: [{ id: "call_1", name: "sql_execute_statement", arguments: close }] }),
      replyExchange(MODELS.openai, { text: approved ? "Order 3 is shipped." : "The change was refused.", id: "02" }),
    ] }, () => closeOrder(db, (request) => {
      asked.push(`${request.toolName}: ${String(request.arguments.sql)}`);
      return { approved, reason: approved ? "operator approved" : "operator refused" };
    }));
    assert.deepEqual(asked, [`sql_execute_statement: ${close.sql}`]);
    assert.ok(requests[0]!.view.tools.includes("sql_execute_statement"));
    assert.equal(result.toolResults[0]!.ok, approved);
    assert.equal(status(db).status, approved ? "shipped" : "open");
  });
}

test("a database opened read-only refuses a write even through execute_statement", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-sql-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "orders.db");
  const writable = ordersDatabase();
  writable.exec(`VACUUM INTO '${file}'`);
  writable.close();
  const db = openReadOnly(file);
  const tools = createSqlTools({ client: sqliteClient(db), dialect: "sqlite", allowWrites: true });
  const write = tools.find((tool) => tool.name === "sql_execute_statement")!;
  await assert.rejects(async () => write.execute(close, {} as Parameters<typeof write.execute>[1]), { code: "database_error" });
  assert.equal(status(db).status, "open");
  db.close();
});
