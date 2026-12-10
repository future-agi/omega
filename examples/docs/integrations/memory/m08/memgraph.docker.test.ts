// The Memgraph page's minimal example against a REAL Memgraph server in Docker, over Bolt: it must
// print exactly the lines the page shows. It runs only when OMEGA_TEST_MEMGRAPH_PORT names a server
// (so it never writes into a database another program owns); the first test always runs and checks
// that the page shows an output block at all.
//
//   docker run -d --name omega-memgraph -m 1g -p 7687:7687 memgraph/memgraph:3.13.1
//   OMEGA_TEST_MEMGRAPH_PORT=7687 node --import tsx --import ./examples/docs/_shared/preload.ts \
//     --test examples/docs/integrations/memory/m08/memgraph.docker.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { MemgraphMemoryStore, type BoltClientOptions } from "@omega/memory";
import { pageOutputAfter, printedBy, runPrefix, tcpOpen } from "../live-output.ts";
import { main } from "./memgraph.ts";

const PAGE = "docs/public-docs/integrations/memory/memgraph.md";
const EXAMPLE = "examples/docs/integrations/memory/m08/memgraph.ts";
const PORT = process.env.OMEGA_TEST_MEMGRAPH_PORT;
const memgraph: BoltClientOptions = { host: process.env.OMEGA_TEST_MEMGRAPH_HOST ?? "127.0.0.1", port: Number(PORT ?? 7687) };
const live = PORT !== undefined && (await tcpOpen(memgraph.host!, memgraph.port!));

test("the page shows what the example prints", () => {
  assert.equal(pageOutputAfter(PAGE, EXAMPLE).length, 2);
});

test("the example prints the page's output against a real Memgraph", { skip: !live && "set OMEGA_TEST_MEMGRAPH_PORT to a running Memgraph" }, async () => {
  const keyPrefix = runPrefix("memgraph");
  try {
    const { result: hits, printed } = await printedBy(() => main({ memgraph, keyPrefix }));
    assert.deepEqual(printed, pageOutputAfter(PAGE, EXAMPLE));
    assert.match(hits[1]!.reason ?? "", /1 hop away via "project atlas"/);
    console.log(`memgraph: ${printed.join(" | ")}`);
  } finally {
    const cleanup = await MemgraphMemoryStore.open({ memgraph, keyPrefix });
    await cleanup.dropPrefix();
    await cleanup.close();
  }
});
