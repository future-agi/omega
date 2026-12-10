// Tests for "Answer in the tool's place" on "Require approval".
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./answer-in-the-tools-place-output.ts";

test("a reviewer response or result answers the call; a response over 16 KiB is refused", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await main();
  const read = (i: number) => JSON.parse(requests[i]!.view.toolResults[0]!.output);
  assert.equal(read(1).approval, "responded");
  assert.equal(read(1).respondedBy, "reviewer");
  assert.equal(read(3).result.status, "queued for manager");
  assert.deepEqual(read(5), { approval: "rejected", reason: "A reviewer response exceeds the 16 KiB UTF-8 limit." });
});
