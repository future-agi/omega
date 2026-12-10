// Each prefix writes its own `<prefix>_records` table, each store lists only its own records, and a
// prefix that is not an identifier is refused at `open`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { databases } from "../../lancedb-stand-in.ts";
import { standInPackage } from "../../optional-packages.ts";
import { main } from "./table-prefix.ts";

test("tablePrefix separates tenants inside one directory", async () => {
  standInPackage("@lancedb/lancedb", new URL("../../lancedb-stand-in.ts", import.meta.url).href);
  const { seen, refused } = await main("memory://docs-prefix");
  assert.deepEqual(seen, {
    acme: ["Acme's fiscal year starts in April."],
    globex: ["Globex's fiscal year starts in July."]
  });
  assert.deepEqual([...databases.get("memory://docs-prefix")!.keys()].sort(), ["acme_memory_records", "globex_memory_records"]);
  assert.match(refused, /lancedb table prefix "acme-memory" must match \[A-Za-z_\]\[A-Za-z0-9_\]\*/);
});
