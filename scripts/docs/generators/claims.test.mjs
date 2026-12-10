import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { a4Tree } from "../gates/_fixture-a4.mjs";
import { CLAIMS_FILE, computeClaims, literalCount, renderClaims } from "./claims.mjs";

const GENERATOR = fileURLToPath(new URL("./claims.mjs", import.meta.url));

/** A tree holding every registry the claims generator reads. */
const REGISTRIES = {
  "package.json": JSON.stringify({ packageManager: "pnpm@10.12.1", scripts: { "docs:cookbooks": "node examples/cookbook/run-all.mjs", "docs:snippets": "node scripts/run-snippets.mjs" } }),
  ".github/workflows/ci.yml": ["jobs:", "  verify:", "    steps:", "      - uses: actions/setup-node@v4", "        with:", "          node-version: 22", "      - run: pnpm docs:cookbooks", "      - run: pnpm docs:snippets", ""].join("\n"),
  ".github/workflows/nightly.yml": 'jobs:\n  n:\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: "22"\n',
  // A pinned patch release counts as its major; a matrix expression is not a version.
  ".github/workflows/security.yml": "jobs:\n  s:\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 22.23.3\n  lines:\n    strategy:\n      matrix:\n        node: [\"24\", \"26\"]\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: ${{ matrix.node }}\n",
  "packages/core/package.json": JSON.stringify({ name: "@omega/core", version: "0.0.1", engines: { node: ">=20" }, exports: { ".": "./dist/index.js", "./a": "./dist/a.js", "./b": "./dist/b.js" } }),
  "packages/memory/package.json": JSON.stringify({ name: "@omega/memory", version: "0.0.2", engines: { node: ">=20" } }),
  // A folder under packages/ with no package.json is not a package.
  "packages/scratch/notes.md": "not a package\n",
  "packages/sdk/src/surface.ts": 'export const PUBLIC_SDK_VALUE_EXPORTS = [\n  "agent",\n  // "commentedOut",\n  "tool"\n] as const;\n',
  "packages/cli/src/cli-main.ts": [
    "export async function main(argv: string[]): Promise<number> {",
    "  const [command] = argv;",
    '  if (command === "run") return 0;',
    '  if (command === "doctor" || command === "dr") return 0;',
    "  throw new Error(`Unknown command: ${command}`);",
    "}",
    ""
  ].join("\n"),
  "packages/core/src/mcp-registry-catalog.generated.ts": [
    "export const MCP_SERVER_CATALOG: readonly McpCatalogServer[] = Object.freeze([",
    '  { id: "filesystem", description: "Reads {files} and [dirs]", args: ["-y", "x"] },',
    "  // { id: 'commented-out' },",
    '  { id: "git", tags: ["git", "local"] }',
    "]);",
    ""
  ].join("\n"),
  // Three builtIn ids: a template id stands for every region, and a builtIn flag inside a string is not one.
  "packages/core/src/model-list-prices.ts": [
    "export const OMEGA_MODEL_LIST_PRICES: readonly P[] = Object.freeze([",
    '  entry(["vertex:a", "vertex:a@global"], { inputPerMillionUsd: 1 }, V, "Table: a (input, output)", true),',
    "  entry([`vertex:a@${REGION}`], { inputPerMillionUsd: 2 }, V, \"Table: a, regional\", true),",
    '  entry(["vertex-maas:b"],',
    '    { inputPerMillionUsd: 3 }, V, "Table: b", true),',
    '  entry(["plain:c"], PRICE, V, "Table: c, true"),',
    '  entry(claude("d"), PRICE, V, `${ROW}: d`)',
    "]);",
    ""
  ].join("\n"),
  "packages/core/src/memory-vertex-vector-search.ts": "export class VertexVectorSearchMemoryStore {}\n",
  "packages/memory/src/backends/memory-qdrant.ts": "export class QdrantMemoryStore {}\n",
  "packages/memory/src/backends/memory-mysql.ts": "export class MysqlMemoryStore {}\n",
  "packages/memory/src/backends/memory-mysql-client.ts": "export class MysqlClient {}\n",
  "packages/memory/src/backends/memory-mysql-protocol.ts": "export {};\n",
  "packages/memory/src/backends/memory-qdrant.docker.test.ts": "export {};\n",
  "packages/memory/src/backends/memory-pinecone-fake.ts": "export {};\n",
  "packages/memory/src/backends/memory-bolt-packstream.ts": "export {};\n",
  "packages/memory/src/backends/memory-pgvector-candidates.ts": "export {};\n",
  "packages/memory/src/backends/memory-pgvector-scan.ts": "export {};\n",
  "examples/cookbook/02-no-readme/index.mjs": "export {};\n",
  "docs/public-docs/integrations/qdrant.md": "# Qdrant\n<!-- page: type=integration status=ready evidence=daemon -->\n\nA backend.\n",
  "docs/public-docs/tutorials/support-desk.md": "# Support desk\n",
  "packages/cli/src/connect/backend.ts": "export const VENDOR_PROFILES: Record<string, { defaultModel: string }> = {\n  openai: { defaultModel: \"a\" },\n  groq: { defaultModel: \"b\" }\n};\n"
};

test("claims generator: every value is read from its registry", (t) => {
  const root = a4Tree(t, REGISTRIES);
  const claims = computeClaims(root);
  const values = Object.fromEntries(Object.entries(claims).map(([key, claim]) => [key, claim.value]));
  assert.deepEqual(values, {
    "cli-families": "2",
    "connect-vendors": "2",
    "cookbook-recipes": "1",
    "core-subpaths": "2",
    "integration-pages": "1",
    "mcp-catalog-servers": "2",
    "memory-backends": "3",
    "node-declared": ">=20",
    "node-tested": "22",
    packages: "2",
    "pnpm-version": "10.12.1",
    "priced-models": "3",
    "sdk-values": "2",
    "tutorial-pages": "1",
    "version:@omega/core": "0.0.1",
    "version:@omega/memory": "0.0.2"
  });
  assert.equal(literalCount("export const X = [1, [2, 3], { a: '}' }];", "X"), 3);
});

test("claims generator: --check fails on a missing or stale file and passes once written", (t) => {
  const root = a4Tree(t, REGISTRIES);
  const run = (args) => spawnSync(process.execPath, [GENERATOR, "--root", root, ...args], { encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } });
  assert.equal(run(["--check"]).status, 1);
  assert.equal(run([]).status, 0);
  assert.equal(readFileSync(path.join(root, CLAIMS_FILE), "utf8"), renderClaims(computeClaims(root)));
  assert.equal(run(["--check"]).status, 0);
  assert.equal(run(["--bogus"]).status, 2);
});
