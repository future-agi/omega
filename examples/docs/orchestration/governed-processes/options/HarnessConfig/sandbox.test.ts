// sandboxOptions.defaultTimeoutMs kills a slow command and maxOutputBytes truncates its output; a
// custom provider passed as `sandbox` runs every ctx.exec.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { main } from "./sandbox.ts";

test("the timeout and output cap apply, and a custom provider sees the commands", async (t) => {
  const { root, limited, seen } = await main();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  assert.deepEqual(limited, { slowTimedOut: true, loudBytes: 64, loudTruncated: true });
  assert.deepEqual(seen, ["exec -e 0"]);
});
