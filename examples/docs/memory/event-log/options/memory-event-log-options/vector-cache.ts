// MemoryEventLogOptions: `vectorCache`, where recall keeps the embedding of each event it embeds.
// A file-backed log gets a sidecar file by default; `false` turns it off; a store you pass wins.
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createMemoryEventLog,
  createMemoryVectorStore,
  memoryVectorCacheKey
} from "@omega/memory";

export async function main(dir = mkdtempSync(join(tmpdir(), "omega-log-"))) {
  const filePath = join(dir, "events.jsonl");
  const byDefault = createMemoryEventLog({ filePath }); // (1)
  byDefault.vectorCache?.put(memoryVectorCacheKey("my-embedder", "hello"), [0.1, 0.2]);
  const sidecar = existsSync(`${filePath}.vectors.jsonl`);

  const off = createMemoryEventLog({ filePath: join(dir, "b.jsonl"), vectorCache: false }); // (2)

  const shared = createMemoryVectorStore(); // (3)
  const first = createMemoryEventLog({ filePath: join(dir, "c.jsonl"), vectorCache: shared });
  const second = createMemoryEventLog({ filePath: join(dir, "d.jsonl"), vectorCache: shared });

  return {
    sidecar,
    off: off.vectorCache,
    sameStore: first.vectorCache === shared && second.vectorCache === shared,
    inMemoryLog: createMemoryEventLog().vectorCache // (4)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
