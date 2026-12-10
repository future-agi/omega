// Before (Mem0 open source, Node SDK mem0ai 3.x): export one user's memories to a JSON file, for
// "Export from Mem0" on docs/public-docs/get-started/migrate/memory-from-mem0-and-others.md.
// Written for that page, not copied. Runs in your Mem0 project; not run by Omega's CI and not
// type-checked (tsconfig excludes before/). `./mem0-config.ts` stands for the configuration your
// app already passes to `new Memory(...)`, so the export reads the same vector store.
// API checked on 2026-09-26 against the published types
// https://unpkg.com/mem0ai@3.3.1/dist/oss/index.d.ts and the source
// https://github.com/mem0ai/mem0/blob/main/mem0-ts/src/oss/src/memory/index.ts: getAll returns
// { results }, each item with id, memory, createdAt, metadata and user_id, agent_id or run_id,
// and at most 20 items unless topK is raised. The Python SDK's get_all names the creation time
// created_at (https://github.com/mem0ai/mem0/blob/main/mem0/memory/main.py), which is the name
// the Omega import on that page reads, so the export renames it.

import { writeFile } from "node:fs/promises";
import { Memory } from "mem0ai/oss";
import { config } from "./mem0-config.ts";

export async function main(userId = "alice", file = "mem0-export.json") {
  const memory = new Memory(config);
  const { results } = await memory.getAll({ filters: { user_id: userId }, topK: 100_000 });
  const rows = results.map(({ createdAt, ...item }) => ({ ...item, created_at: createdAt }));
  await writeFile(file, JSON.stringify({ results: rows }, null, 2));
  console.log(`${rows.length} memories written to ${file}`);
  return rows;
}
