// The Kuzu page's minimal example against a REAL Kuzu API server in Docker: it must print exactly
// the lines the page shows. It runs only when OMEGA_TEST_KUZU_URL names a server whose root answers
// with Kuzu's version and mode; the first test always runs and checks that the page shows an output
// block at all.
//
//   docker run -d --name omega-kuzu -m 1g -p 8000:8000 -e KUZU_DIR=/database kuzudb/api-server:0.11.2
//   OMEGA_TEST_KUZU_URL=http://127.0.0.1:8000 node --import tsx --import ./examples/docs/_shared/preload.ts \
//     --test examples/docs/integrations/memory/m08/kuzu.docker.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { KuzuMemoryStore } from "@omega/memory";
import { pageOutputAfter, printedBy, runPrefix } from "../live-output.ts";
import { main } from "./kuzu.ts";

const PAGE = "docs/public-docs/integrations/memory/kuzu.md";
const EXAMPLE = "examples/docs/integrations/memory/m08/kuzu.ts";
const URL = process.env.OMEGA_TEST_KUZU_URL;

async function kuzuVersion(): Promise<string | undefined> {
  if (URL === undefined) return undefined;
  try {
    const response = await fetch(`${URL}/`, { signal: AbortSignal.timeout(3000) });
    const body = (await response.json()) as { version?: unknown; mode?: unknown };
    return typeof body.version === "string" && typeof body.mode === "string" ? body.version : undefined;
  } catch {
    return undefined;
  }
}

const version = await kuzuVersion();

test("the page shows what the example prints", () => {
  assert.equal(pageOutputAfter(PAGE, EXAMPLE).length, 2);
});

test(`the example prints the page's output against Kuzu ${version ?? "(not running)"}`, { skip: version === undefined && "set OMEGA_TEST_KUZU_URL to a running Kuzu API server" }, async () => {
  const kuzu = { url: URL! };
  const tablePrefix = runPrefix("kuzu");
  try {
    const { result: hits, printed } = await printedBy(() => main({ kuzu, tablePrefix }));
    assert.deepEqual(printed, pageOutputAfter(PAGE, EXAMPLE));
    assert.match(hits[1]!.reason ?? "", /1 hop away via "project atlas"/);
    console.log(`kuzu ${version}: ${printed.join(" | ")}`);
  } finally {
    const cleanup = await KuzuMemoryStore.open({ kuzu, tablePrefix });
    await cleanup.dropTables();
    await cleanup.close();
  }
});
