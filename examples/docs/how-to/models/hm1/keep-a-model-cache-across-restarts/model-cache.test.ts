// Tests for the model-cache how-to: the SQLite cache across a second store, the Redis variation
// against an in-file stand-in client, and the page's include blocks against the example lines.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { withModelResponseCache, type PersistentCacheRedisClient } from "@omega/core";
import { ask, cached, main, redisCache, request, standInProvider } from "./model-cache.ts";

// Every test loads the package root, whose first import can be slow on a cold cache.
const ROOT_IMPORT = { timeout: 60_000 };

const PAGE = "../../../../../../docs/public-docs/how-to/models/keep-a-model-cache-across-restarts.md";
const INCLUDE = "<!-- include: examples/docs/how-to/models/hm1/keep-a-model-cache-across-restarts/model-cache.ts#L";
const readLocal = (path: string): string => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");

/** The page's include blocks: the line range each names and the fenced lines under it (line splits, no regex). */
function includeBlocks(page: string): { from: number; to: number; body: string[] }[] {
  const lines = page.split("\n");
  const blocks: { from: number; to: number; body: string[] }[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!line.startsWith(INCLUDE) || !line.endsWith(" -->")) continue;
    const [from, to] = line.slice(INCLUDE.length, -" -->".length).split("-L").map(Number);
    const end = lines.indexOf("```", index + 2);
    blocks.push({ from: from!, to: to!, body: lines.slice(index + 2, end) });
  }
  return blocks;
}

/** Page text outside fenced blocks, HTML comments and inline code spans. */
function proseOf(page: string): string[] {
  const prose: string[] = [];
  let fenced = false;
  for (const line of page.split("\n")) {
    if (line.startsWith("```")) { fenced = !fenced; continue; }
    if (fenced || line.startsWith("<!--")) continue;
    prose.push(line.split("`").filter((_, index) => index % 2 === 0).join(" "));
  }
  return prose;
}

test("a second store on the same database answers a repeated request without a model call", ROOT_IMPORT, async (t) => {
  t.mock.method(console, "log", () => {});
  const result = await main();
  assert.equal(result.calls, 1);
  assert.deepEqual(result.second, result.first);
});

test("a different request is a miss", ROOT_IMPORT, async () => {
  const database = new DatabaseSync(":memory:");
  const { provider, calls } = standInProvider();
  const provider2 = cached(provider, database);
  await provider2.generate(request);
  await provider2.generate(ask("Capital of Spain?"));
  assert.equal(calls.count, 2);
  database.close();
});

test("another namespace on the same database does not see the entry", ROOT_IMPORT, async () => {
  // Loaded here, not statically, so the other tests still collect while the root export is missing.
  const { SqliteModelResponseCache } = await import("@omega/core");
  const database = new DatabaseSync(":memory:");
  const { provider, calls } = standInProvider();
  await cached(provider, database).generate(request);
  const other = withModelResponseCache(provider, new SqliteModelResponseCache({
    database, namespace: "tenant-b"
  }));
  await other.generate(request);
  assert.equal(calls.count, 2);
  database.close();
});

test("variation: the Redis cache stores and returns a response through the client", ROOT_IMPORT, async () => {
  const values = new Map<string, string>();
  const commands: string[][] = [];
  const client: PersistentCacheRedisClient = {
    async command(args) {
      commands.push([...args]);
      if (args[0] === "SET") { values.set(args[1]!, args[2]!); return "OK"; }
      if (args[0] === "GET") return values.get(args[1]!) ?? null;
      throw new Error("unexpected command");
    }
  };
  const { provider, calls } = standInProvider();
  const wrapped = withModelResponseCache(provider, redisCache(client));
  const first = await wrapped.generate(request);
  const second = await withModelResponseCache(provider, redisCache(client)).generate(request);
  assert.equal(calls.count, 1);
  assert.deepEqual(second, first);
  const set = commands.find((command) => command[0] === "SET")!;
  assert.deepEqual(set.slice(3), ["EX", "3600"]);
  assert.ok(!set[1]!.includes("Portugal"), "the key is a digest");
});

test("each include block on the page shows the example code its step describes", ROOT_IMPORT, () => {
  const source = readLocal("./model-cache.ts").split("\n");
  const blocks = includeBlocks(readLocal(PAGE));
  const starts = ["export function sqliteCache(", "export function cached(", "export async function main()", "export function redisCache("];
  assert.equal(blocks.length, starts.length);
  blocks.forEach((block, index) => {
    assert.deepEqual(block.body, source.slice(block.from - 1, block.to), `block ${String(index + 1)} matches its lines`);
    assert.ok(block.body[0]!.startsWith(starts[index]!), `block ${String(index + 1)} starts at ${starts[index]!}`);
  });
  for (const marker of ["(1)", "(2)", "(3)", "(4)"]) assert.ok(blocks[0]!.body.join("\n").includes(`// ${marker}`), `step 1 holds ${marker}`);
  assert.ok(blocks[2]!.body.join("\n").includes("// (1)"), "ask twice holds (1)");
});

test("the example and the page import the stores from @omega/core", ROOT_IMPORT, () => {
  const source = readLocal("./model-cache.ts");
  assert.ok(source.includes('} from "@omega/core";'));
  assert.ok(!source.includes("packages/core/src/"), "no deep source import");
  const page = readLocal(PAGE);
  assert.ok(!page.includes("Until the root export lands"));
  assert.ok(!page.includes("not exported"));
});

test("the page prose outside code and quotes avoids never and always", ROOT_IMPORT, () => {
  for (const line of proseOf(readLocal(PAGE))) {
    const lower = line.toLowerCase();
    assert.ok(!lower.includes("never") && !lower.includes("always"), line);
  }
});

test("the repeated-model-calls entry tells the reader to set failOpen: false to see a failing store", ROOT_IMPORT, () => {
  const entry = readLocal(PAGE).split("\n").find((line) => line.startsWith("- **Every call still reaches the model.**"));
  assert.ok(entry !== undefined && entry.includes("`failOpen: false`"));
});
