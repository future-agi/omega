// memoryTools: Monday's run saves the preference through memory_remember (checked on disk), and
// Friday's run, in a new session, finds it with memory_search.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { answer, MODEL } from "./replies.ts";
import { main } from "./memory-tools.ts";

test("memory_remember saves and checks the fact; memory_search finds it in a later session", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-memory-tools-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const save = { id: "call_01", name: "memory_remember", arguments: { fact: "Ada prefers aisle seats." } };
  const search = { id: "call_02", name: "memory_search", arguments: { query: "seats prefers" } };
  const exchanges = [
    replyExchange(MODEL, { id: "01", toolCalls: [save] }, { tools: ["memory_remember", "memory_search"] }),
    answer("02", "Saved: you prefer aisle seats.", { toolResultIncludes: ['"ok":true', '"checkedAgainst":"disk"'] }),
    replyExchange(MODEL, { id: "03", toolCalls: [search] }, { userIncludes: ["Which seats do I prefer?"] }),
    answer("04", "You prefer aisle seats.", { toolResultIncludes: ["Ada prefers aisle seats."] })
  ];
  const { result } = await withReplay({ exchanges }, () => main(join(dir, "memory.json")));

  const [saved] = result.monday.memoriesWritten;
  assert.equal(saved!.scope, "user");
  assert.equal(saved!.ownerId, "ada");
  assert.equal(saved!.sessionId, undefined, "the fact is not bound to Monday's session");
  // memory_search returns a note telling the model to answer from the facts, the facts, and each record's id and
  // write time, so a later memory_remember can name the facts it replaces.
  assert.deepEqual(result.friday.toolResults.map((r) => r.content), [
    {
      ok: true,
      note: "These facts were recalled from memory. Answer from them.",
      facts: ["Ada prefers aisle seats."],
      records: [{ id: saved!.id, fact: "Ada prefers aisle seats.", written: saved!.updatedAt }]
    }
  ]);
  assert.equal(result.friday.content, "You prefer aisle seats.");
});
