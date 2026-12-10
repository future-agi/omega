// The FalkorDB page's minimal example against a REAL FalkorDB server in Docker: it must print
// exactly the lines the page shows. It runs only when OMEGA_TEST_FALKORDB_PORT names a server (so
// it never writes into a Redis another program owns); the first test always runs and checks that
// the page shows an output block at all.
//
//   docker run -d --name omega-falkordb -m 1g -p 6379:6379 falkordb/falkordb:v4.22.0
//   OMEGA_TEST_FALKORDB_PORT=6379 node --import tsx --import ./examples/docs/_shared/preload.ts \
//     --test examples/docs/integrations/memory/m08/falkordb.docker.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { FalkorDbMemoryStore, type RedisClientOptions } from "@omega/memory";
import { pageOutputAfter, printedBy, runPrefix, tcpOpen } from "../live-output.ts";
import { main } from "./falkordb.ts";

const PAGE = "docs/public-docs/integrations/memory/falkordb.md";
const EXAMPLE = "examples/docs/integrations/memory/m08/falkordb.ts";
const PORT = process.env.OMEGA_TEST_FALKORDB_PORT;
const redis: RedisClientOptions = { host: process.env.OMEGA_TEST_FALKORDB_HOST ?? "127.0.0.1", port: Number(PORT ?? 6379) };
const live = PORT !== undefined && (await tcpOpen(redis.host!, redis.port!));

test("the page shows what the example prints", () => {
  assert.equal(pageOutputAfter(PAGE, EXAMPLE).length, 2);
});

test("the example prints the page's output against a real FalkorDB", { skip: !live && "set OMEGA_TEST_FALKORDB_PORT to a running FalkorDB" }, async () => {
  const graphName = runPrefix("falkordb");
  try {
    const { result: hits, printed } = await printedBy(() => main({ redis, graphName }));
    assert.deepEqual(printed, pageOutputAfter(PAGE, EXAMPLE));
    assert.match(hits[1]!.reason ?? "", /1 hop away via "project atlas"/);
    console.log(`falkordb: ${printed.join(" | ")}`);
  } finally {
    const cleanup = await FalkorDbMemoryStore.open({ redis, graphName });
    await cleanup.dropGraph();
    await cleanup.close();
  }
});
