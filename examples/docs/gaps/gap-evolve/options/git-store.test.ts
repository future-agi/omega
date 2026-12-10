// Options of createGitBranchStore: keyless and model-free; the printed lines pin each option's effect.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./git-store.ts";

export const EXPECTED = [
  "defaults             committed retry.txt, slow.txt; dropped note",
  "requireVerify false  committed note.txt, retry.txt, slow.txt; dropped none",
  "runTimeoutMs 300     committed retry.txt; dropped note, slow",
];

test("an unverifiable trait is dropped unless requireVerify is false, and a slow verify command times out", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
