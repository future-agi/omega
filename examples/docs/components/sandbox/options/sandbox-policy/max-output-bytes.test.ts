// maxOutputBytes: the head and the tail are kept, the middle is replaced by one marker line, and the
// result carries truncated and the stream's total, on every platform.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./max-output-bytes.ts";

test("a command past maxOutputBytes keeps its first and last 20 bytes, with the marker between", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "truncated: true, stdout total: 3893 bytes",
    "1",
    "2",
    "3",
    "4",
    "5",
    "6",
    "7",
    "8",
    "9",
    "10",
    "[omega sandbox: 3853 bytes of stdout omitted here; kept the first 20 and the last 20 of 3893 bytes (maxOutputBytes 40)]",
    "96",
    "997",
    "998",
    "999",
    "1000"
  ]);
});
