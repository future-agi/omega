// One agent, one function, two stores: the in-process store and PostgreSQL with pgvector (the real
// driver against an in-process stand-in for the database). The model is shown the same memory, in
// the same order, from both.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { pgStandIn } from "../../integrations/memory/m06/pgvector-stand-in.ts";
import { ACCOUNT_INSTRUCTIONS, NOTICE_ANSWER, NOTICE_QUESTION, TWO_STORES } from "./replies.ts";
import { main as output } from "./same-agent-two-stores-output.ts";
import { main } from "./same-agent-two-stores.ts";

const LINES = [
  "in-process recalled 2, first: Acme's contract needs 60 days' notice to cancel.",
  `in-process answer: ${NOTICE_ANSWER}`,
  "pgvector   recalled 2, first: Acme's contract needs 60 days' notice to cancel.",
  `pgvector   answer: ${NOTICE_ANSWER}`,
  "same recall on both stores: true"
];

/** The system prompt with the per-store record ids and context-pack ids taken out. */
const withoutIds = (system: string) =>
  system.replace(/mem_[0-9a-f-]+/g, "mem_*").replace(/ctxv_[0-9a-f]+/g, "ctxv_*").replace(/recorded-at=\S+/g, "recorded-at=*")
    .replace(/"written":"[^"]+"/g, '"written":"*"');

test("the same agent code recalls the same memory from the in-process store and from pgvector", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const database = pgStandIn();
  const { result, requests } = await withReplay({ exchanges: TWO_STORES }, () => main({ client: database }));

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), LINES);
  // Two model calls, one per store, each with the recalled records in the system prompt.
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.ok(request.view.system.startsWith(`${ACCOUNT_INSTRUCTIONS}\n\nMemory context:\n`));
    assert.deepEqual(request.view.messages.map((message) => message.text), [NOTICE_QUESTION]);
  }
  // Byte for byte the same prompt, order included, apart from the ids each store minted and the write times.
  assert.equal(withoutIds(requests[0]!.view.system), withoutIds(requests[1]!.view.system));
  assert.match(
    requests[0]!.view.system,
    /recorded-at=\S+ Acme's contract needs 60 days' notice[\s\S]*recorded-at=\S+ Acme pays invoices by bank transfer/
  );
  // The second store really is PostgreSQL: the driver created its table and wrote both records there.
  assert.match(database.statements[0]!.sql, /CREATE TABLE IF NOT EXISTS omega_memory_records/);
  const inserts = database.statements.filter((statement) => statement.sql.includes("(id, scope, record)"));
  assert.equal(inserts.length, 2);
  assert.deepEqual(result.map((run) => run.content), [NOTICE_ANSWER, NOTICE_ANSWER]);
});

test("a second run on the same database prints the same lines: the example removes the notes it wrote", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const database = pgStandIn();
  await withReplay({ exchanges: TWO_STORES }, () => main({ client: database }));
  await withReplay({ exchanges: TWO_STORES }, () => main({ client: database }));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [...LINES, ...LINES]);
  assert.equal(database.records.get("omega_memory_records")?.size ?? 0, 0);
});

test("the output script prints the lines the page shows", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), LINES);
});
