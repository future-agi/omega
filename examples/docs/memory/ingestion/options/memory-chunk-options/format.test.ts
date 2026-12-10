import assert from "node:assert/strict";
import { test } from "node:test";
import { chunkMemoryDocumentDetailed } from "@omega/memory";
import { main } from "./format.ts";

const binding = { scope: "global" } as const;
const provenance = { sourceUri: "u", channel: "c", actor: "a" };

test("detection finds the table; a declared format and formatAware: false win", async () => {
  assert.deepEqual(await main(), {
    detected: "csv (content): 3 chunk(s)",
    declared: "prose (declared): 1 chunk(s)",
    prose: "prose (declared): 1 chunk(s)"
  });
});

test("a declared format that does not parse throws; a file name whose body does not parse is chunked as prose", () => {
  const broken = { id: "b", text: "[1, 2", binding, provenance };
  assert.throws(() => chunkMemoryDocumentDetailed(broken, { format: "json" }), { code: "MEMING_MALFORMED_STRUCTURE" });
  const named = chunkMemoryDocumentDetailed({ ...broken, fileName: "b.json" });
  assert.equal(named.detection.format, "prose");
  assert.match(named.detection.reason, /does not parse as json/);
});
