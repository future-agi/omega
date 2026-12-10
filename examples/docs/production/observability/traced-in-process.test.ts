// Trace your own functions: the example records an answer span with a generation span under it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./traced-in-process.ts";

test("the traced function and the wrapped client each record one span, the generation under the answer", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => { lines.push(line); });
  await main();
  assert.deepEqual(lines, ["Order A-1042 has shipped.", "  openai.chat.completions.create OK (18 in, 6 out)", "answer OK"]);
});
