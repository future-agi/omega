// The Neo4j page's minimal example against a REAL Neo4j server in Docker: it must print exactly the
// lines the page shows. It runs only when OMEGA_TEST_NEO4J_URL names a server whose root answers with
// the v2 Query API (so it never writes into a database another program owns). The first test always
// runs and checks that the page shows an output block at all, so this file never passes by skipping.
//
//   docker run -d --name omega-neo4j -m 1g -e NEO4J_AUTH=none -p 7474:7474 neo4j:5.26
//   OMEGA_TEST_NEO4J_URL=http://127.0.0.1:7474 node --import tsx --import ./examples/docs/_shared/preload.ts \
//     --test examples/docs/integrations/memory/m08/neo4j.docker.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { Neo4jMemoryStore, type Neo4jFetchClientOptions } from "@omega/memory";
import { pageOutputAfter, printedBy, runPrefix } from "../live-output.ts";
import { main } from "./neo4j.ts";

const PAGE = "docs/public-docs/integrations/memory/neo4j.md";
const EXAMPLE = "examples/docs/integrations/memory/m08/neo4j.ts";
const neo4j: Neo4jFetchClientOptions = {
  url: process.env.OMEGA_TEST_NEO4J_URL ?? "",
  ...(process.env.OMEGA_TEST_NEO4J_USER ? { username: process.env.OMEGA_TEST_NEO4J_USER } : {}),
  ...(process.env.OMEGA_TEST_NEO4J_PASSWORD ? { password: process.env.OMEGA_TEST_NEO4J_PASSWORD } : {})
};

async function neo4jVersion(): Promise<string | undefined> {
  if (!neo4j.url) return undefined;
  try {
    const response = await fetch(`${neo4j.url}/`, { signal: AbortSignal.timeout(3000) });
    const body = (await response.json()) as { neo4j_version?: unknown; query?: unknown };
    const queryApi = typeof body.query === "string" && body.query.includes("/query/v2");
    return queryApi && typeof body.neo4j_version === "string" ? body.neo4j_version : undefined;
  } catch {
    return undefined;
  }
}

const version = await neo4jVersion();

test("the page shows what the example prints", () => {
  assert.equal(pageOutputAfter(PAGE, EXAMPLE).length, 2);
});

test(`the example prints the page's output against Neo4j ${version ?? "(not running)"}`, { skip: version === undefined && "set OMEGA_TEST_NEO4J_URL to a running Neo4j" }, async () => {
  const keyPrefix = runPrefix("neo4j");
  try {
    const { result: hits, printed } = await printedBy(() => main({ neo4j, keyPrefix }));
    assert.deepEqual(printed, pageOutputAfter(PAGE, EXAMPLE));
    assert.match(hits[1]!.reason ?? "", /1 hop away via "project atlas"/);
    console.log(`neo4j ${version}: ${printed.join(" | ")}`);
  } finally {
    const cleanup = await Neo4jMemoryStore.open({ neo4j, keyPrefix });
    await cleanup.dropPrefix();
    await cleanup.close();
  }
});
