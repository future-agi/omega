// "Keep long-term memory in PostgreSQL": the shown code writes through a bound store, a new store on
// the same table reads it back, tenants stay apart, an item with a ttl is swept once it expires, and
// every value reaches the client as a bound parameter, not in the SQL text.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PostgresWorkflowStore } from "@omega/core";
import { RecordingClient } from "./fake-client.ts";
import { cleanUp, main, noteMood, openStore, recall, remember } from "./long-term-store.ts";

test("a new store on the same table reads what the first one wrote", async (t) => {
  t.mock.method(console, "log", () => {});
  const client = new RecordingClient();
  const result = await main(client);
  assert.deepEqual(result.found, { diet: ["vegetarian"], users: ["users/ada", "users/grace"] });
  assert.deepEqual(result.other, { diet: [], users: [] });
  assert.equal(result.swept, 0);
  assert.equal(client.rows.size, 4);
});

test("creates the table once per store and binds every value as a parameter", async () => {
  const client = new RecordingClient();
  const store = openStore(client);
  await remember(store, "org-a", "workspace-a");
  const creates = client.statements.filter(({ text }) => text.startsWith("CREATE "));
  assert.equal(creates.length, 3);
  const inserts = client.statements.filter(({ text }) => text.startsWith("INSERT"));
  assert.equal(inserts.length, 3);
  for (const { text, values } of inserts) {
    assert.ok(!text.includes("vegetarian") && !text.includes("ada"));
    assert.equal(values.length, 6);
  }
  assert.ok(client.statements.some(({ values }) => JSON.stringify(values).includes("vegetarian")));
  await recall(openStore(client), "org-a", "workspace-a");
  assert.equal(client.statements.filter(({ text }) => text.startsWith("CREATE ")).length, 6);
});

test("an item with a ttl is hidden and swept once it expires", async () => {
  const client = new RecordingClient();
  let now = Date.parse("2026-01-01T00:00:00.000Z");
  const store = new PostgresWorkflowStore({ client, now: () => now });
  await noteMood(store, "org-a", "workspace-a");
  assert.equal(await cleanUp(store), 0);
  now += 3_600_000;
  assert.equal(await cleanUp(store), 1);
  assert.equal(client.rows.size, 0);
});

test("the table DDL on the page is the statements the store runs", async () => {
  const page = readFileSync(new URL("../../../../../docs/public-docs/how-to/workflows/keep-long-term-memory-in-postgres-details.md", import.meta.url), "utf8");
  const sql = /```sql\n([\s\S]*?)```/.exec(page)?.[1];
  assert.ok(sql !== undefined);
  const flat = (text: string) => text.replace(/\s+/g, " ").replace(/\( /g, "(").replace(/ \)/g, ")").trim();
  const client = new RecordingClient();
  await openStore(client).get(["a"], "k");
  const creates = client.statements.filter(({ text }) => text.startsWith("CREATE ")).map(({ text }) => text);
  const statements = flat(sql).split(";").map((statement) => statement.trim()).filter((statement) => statement.length > 0);
  assert.equal(statements.length, creates.length);
  assert.equal(statements[0], flat(creates[0]!));
  // The page names the indexes plainly; the store's names add a hash of the table name.
  for (const [index, create] of creates.slice(1).entries()) {
    const shown = statements[index + 1]!;
    assert.equal(shown.replace(/^CREATE INDEX IF NOT EXISTS \S+ /, ""), flat(create).replace(/^CREATE INDEX IF NOT EXISTS \S+ /, ""));
  }
});
