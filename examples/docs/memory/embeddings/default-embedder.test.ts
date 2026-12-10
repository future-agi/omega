// undefined takes the installed default, null turns the leg off, an explicit embedder wins; the
// source is asked once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveDefaultMemoryEmbedder } from "@omega/memory";
import { main } from "./default-embedder.ts";

test("the embedder option is three-valued", async () => {
  assert.deepEqual(await main(), {
    used: { omitted: "process-default", null: "(no embedding leg)", explicit: "my-embedder" },
    built: 1
  });
  assert.equal(resolveDefaultMemoryEmbedder(), undefined, "the example uninstalls the source");
});
