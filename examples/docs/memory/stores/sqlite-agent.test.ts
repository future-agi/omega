// The SQLite store serves recall and the automatic writes exactly as the in-memory store does, and
// the records survive in the database file.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SqliteMemoryStore } from "@omega/core";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./sqlite-agent.ts";

test("an agent recalls and writes through a database-backed memory store", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-sqlite-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const model = "openai:gpt-6-luna";
  const exchanges = [
    replyExchange(model, { id: "01", text: "Noted: your flight leaves at 07:40." }),
    replyExchange(model, { id: "02", text: "Your flight leaves at 07:40." })
  ];
  const file = join(dir, "memory.db");
  const { result, requests } = await withReplay({ exchanges }, () => main(file));

  assert.equal(result.answer.memoriesRecalled?.length, 2);
  assert.match(requests[1]!.view.system, /Memory context[\s\S]*My flight to Lisbon leaves at 07:40\./);
  assert.equal(result.stored.length, 4);
  const reopened = await SqliteMemoryStore.open(file);
  assert.equal((await reopened.list()).length, 4);
  reopened.close();
});
