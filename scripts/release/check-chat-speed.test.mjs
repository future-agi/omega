// The judgement of check-chat-speed.mjs, and the check that every part of a bundle loads alone, on a small bundle made here.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { brokenParts } from "../../packages/cli/scripts/check-bundle-parts.mjs";
import { judge, LIMITS, lower } from "./check-chat-speed.mjs";

const limits = { start: { most: 2, says: "a start" }, key: { most: 300, says: "a letter" } };

test("a number at its limit is fine, one above it is named", () => {
  assert.deepEqual(judge({ start: 2, key: 300 }, limits).over, []);
  const { over, lines } = judge({ start: 2.01, key: 10 }, limits);
  assert.deepEqual(over, ["start"]);
  assert.match(lines[0], /^OVER start: 2\.01 of at most 2 \(a start\)$/);
  assert.match(lines[1], /^ok {3}key: 10/);
});

test("a watched number is printed and stops nothing, unless it is missing", () => {
  const watched = { memory: { most: 270, isWatched: true, says: "memory" } };
  assert.deepEqual(judge({ memory: 300 }, watched), {
    over: [],
    lines: ["HIGH memory: 300 of at most 270 (memory)"],
  });
  assert.deepEqual(judge({}, watched).over, ["memory"]);
});

test("a number that is missing or no number is over its limit", () => {
  assert.deepEqual(judge({ start: 1 }, limits).over, ["key"]);
  assert.deepEqual(judge({ start: Number.NaN, key: null }, limits).over, ["start", "key"]);
});

test("of two runs the lower one counts, for each number by itself", () => {
  assert.deepEqual(lower({ start: 3, key: 200 }, { start: 2, key: 250 }), { start: 2, key: 200 });
});

test("the names behind a count are those of the last run", () => {
  assert.deepEqual(
    lower({ waited: 2, waitedFor: ["git", "python3"] }, { waited: 1, waitedFor: ["git"] }),
    { waited: 1, waitedFor: ["git"] },
  );
});

test("a start that holds the event loop stops a change: for 51 ms, for a second program, or for a text of 1 MB", () => {
  const fine = Object.fromEntries(Object.entries(LIMITS).map(([name, { most }]) => [name, most]));
  assert.deepEqual(judge(fine).over, []);
  assert.deepEqual(judge({ ...fine, stall: 51, stallWithKey: 51, waited: 2, json: 1001 }).over, [
    "stall",
    "stallWithKey",
    "waited",
    "json",
  ]);
});

test("every limit is set", () => {
  for (const [name, { most, says }] of Object.entries(LIMITS))
    assert.ok(most >= 0 && says.length > 10, name);
});

test("a part of a bundle that cannot be loaded alone is found, and no bundle passes on nothing", async () => {
  const bundle = mkdtempSync(path.join(tmpdir(), "omega-parts-test-"));
  try {
    mkdirSync(path.join(bundle, "chunks"));
    writeFileSync(
      path.join(bundle, "omega.mjs"),
      "export const later = [() => import('./chunks/good.mjs'), () => import(\"./chunks/bad.mjs\")];\n",
    );
    writeFileSync(path.join(bundle, "chunks/good.mjs"), "export const good = 1;\n");
    writeFileSync(
      path.join(bundle, "chunks/bad.mjs"),
      "export const bad = first; const first = 1;\n",
    );
    const { count, broken } = await brokenParts(bundle, 2);
    assert.equal(count, 2);
    assert.deepEqual([...broken.keys()], ["bad.mjs"]);
    assert.match(broken.get("bad.mjs"), /before initialization/);
    writeFileSync(path.join(bundle, "omega.mjs"), "export {};\n");
    await assert.rejects(brokenParts(bundle, 2), /pass on nothing/);
  } finally {
    rmSync(bundle, { recursive: true, force: true });
  }
});
