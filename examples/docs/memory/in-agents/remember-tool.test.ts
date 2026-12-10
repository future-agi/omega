// The tool stores a user-scoped preference, confirms it against the file on disk, and a run in a
// later session recalls it.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { answer, MODEL } from "./replies.ts";
import { main } from "./remember-tool.ts";

test("remember writes through context.remember, checks the disk, and a later session recalls it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-memory-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const call = { id: "call_01", name: "remember", arguments: { fact: "Ada prefers aisle seats." } };
  const exchanges = [
    replyExchange(MODEL, { id: "01", toolCalls: [call] }, { tools: ["remember"] }),
    answer("02", "Saved: you prefer aisle seats.", { toolResultIncludes: ['"ok":true', '"checkedAgainst":"disk"'] }),
    answer("03", "You prefer aisle seats.", { userIncludes: ["Which seats do I prefer?"] })
  ];
  const { result, requests } = await withReplay({ exchanges }, () => main(join(dir, "memory.json")));

  const [saved] = result.monday.memoriesWritten;
  assert.equal(saved!.scope, "user");
  assert.equal(saved!.ownerId, "ada");
  assert.equal(saved!.sessionId, undefined, "the tool did not bind the record to the Monday session");
  assert.deepEqual(result.monday.toolResults.map((r) => r.content), [{ ok: true, checkedAgainst: "disk" }]);
  assert.deepEqual(result.friday.memoriesRecalled?.map((r) => r.content), ["Ada prefers aisle seats."]);
  assert.match(requests[2]!.view.system, /\[user\] t=\S+ said-at=\S+ Ada prefers aisle seats\./);
});
