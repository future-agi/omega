// Challenge 2's solution: the schema is in the system prompt of the first request, run_query is the
// only tool, and the answer takes two requests instead of three.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange, withReplay } from "@future-agi/omega-core/testing";
import { SQL } from "../checkpoint.ts";
import { createShop } from "../shop.ts";
import { main, schemaOf } from "./02-schema-up-front.ts";

test("the model sees every CREATE TABLE statement before its first call", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = mkdtempSync(join(tmpdir(), "omega-sql-challenge-2-"));
  try {
    const db = createShop(join(dir, "shop.sqlite"));
    const { requests } = await withReplay({
      exchanges: [
        replyExchange(MODELS.openai, {
          id: "01",
          toolCalls: [{ id: "call_01", name: "run_query", arguments: { sql: SQL.topProduct } }]
        }, { tools: ["run_query"] }),
        replyExchange(MODELS.openai, { id: "02", text: "The espresso machine: $747." }, { toolResultIncludes: ['"revenue":747'] })
      ]
    }, () => main(db));
    assert.equal(requests.length, 2);
    for (const table of ["customers", "products", "orders"]) {
      assert.ok(requests[0]!.view.system.includes(`CREATE TABLE ${table}`), table);
    }
    assert.equal(schemaOf(db).split(";\n").length, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
