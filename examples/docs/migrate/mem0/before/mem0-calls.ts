// Before (Mem0 open source, Node SDK mem0ai 3.x): add, search, get all and delete one user's
// memories, for "Mem0 code comparison" on
// docs/public-docs/get-started/migrate/memory-from-mem0-and-others.md. Written for that page, not
// copied. Not run by Omega's CI and not type-checked (tsconfig excludes before/).
// API checked on 2026-09-26 against https://docs.mem0.ai/open-source/node-quickstart,
// https://docs.mem0.ai/migration/oss-v2-to-v3, the published types
// https://unpkg.com/mem0ai@3.3.1/dist/oss/index.d.ts and the source
// https://github.com/mem0ai/mem0/blob/main/mem0-ts/src/oss/src/memory/index.ts: add takes userId,
// while search and getAll take filters keyed user_id, and both return 20 results by default.

import { Memory } from "mem0ai/oss";

export async function main() {
  const memory = new Memory();

  await memory.add("I love hiking in the Alps", { userId: "alice" });
  await memory.add("I love sailing", { userId: "bob" });

  const hits = await memory.search("outdoor activities", { filters: { user_id: "alice" } });
  const all = await memory.getAll({ filters: { user_id: "alice" } });
  const deleted = await memory.delete(all.results[0]!.id);

  console.log(`search: ${hits.results.map((hit) => hit.memory).join(" | ")}`);
  console.log(`get_all: ${all.results.map((item) => item.memory).join(" | ")}`);
  console.log(`delete: ${deleted.message}`);
  return { hits, all, deleted };
}
