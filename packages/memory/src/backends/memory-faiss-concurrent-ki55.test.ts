import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FaissMemoryStore, type FaissIndex } from "./memory-faiss.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";

class FlatIp implements FaissIndex {
  private readonly rows: (readonly number[])[] = [];
  constructor(readonly dim: number) {}
  add(v: readonly number[]): void { this.rows.push(v); }
  ntotal(): number { return this.rows.length; }
  search(q: readonly number[], k: number) {
    const scored = this.rows.map((r, i) => ({ i, s: r.reduce((a, x, j) => a + x * (q[j] ?? 0), 0) })).sort((a, b) => b.s - a.s).slice(0, k);
    return { labels: scored.map((x) => x.i), distances: scored.map((x) => x.s) };
  }
}
const open = (p: string) => FaissMemoryStore.open(p, { indexConstructor: FlatIp, embedder: createForgeEmbedder(16) });
const rec = (text: string) => ({ scope: "agent", agentId: "a", content: text, tags: [], importance: 0.5 }) as never;

describe("FaissMemoryStore concurrent writes (known issue 55)", () => {
  it("keeps every record when two store objects put at the same time", async () => {
    const dir = mkdtempSync(join(tmpdir(), "el-faiss-"));
    const p = join(dir, "store.json");
    const a = await open(p);
    const b = await open(p);
    await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 === 0 ? a : b).put(rec(`fact number ${String(i)}`))));
    expect(JSON.parse(readFileSync(p, "utf8")).records).toHaveLength(8);
    expect(readdirSync(dir)).toEqual(["store.json"]);
  });
});
