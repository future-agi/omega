import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./connectors.ts";

test("a configured connector first in the list wins; a list without text refuses Markdown", async () => {
  assert.deepEqual(await main(), {
    byDefault: ["prices-2026 row 1", "prices-2026 row 2"],
    configured: ["price list row 1", "price list row 2"],
    replaced: "MEMING_UNSUPPORTED_SOURCE: Supported: tabular"
  });
});
