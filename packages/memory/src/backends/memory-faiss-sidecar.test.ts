import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FaissMemoryStore, FaissSidecarCorruptError, type FaissIndex } from "./memory-faiss.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";

/** A real (exact, brute-force inner-product) index — the sidecar is the store of record, FAISS only ranks. */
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
const EMB = createForgeEmbedder(16);
const open = (p: string) => FaissMemoryStore.open(p, { indexConstructor: FlatIp, embedder: EMB });
const rec = (text: string) => ({ scope: "agent", agentId: "a", content: text, tags: [], importance: 0.5 }) as never;

describe("FaissMemoryStore sidecar durability", () => {
  it("a truncated sidecar is quarantined and refuses to be replaced; 3 records survive", async () => {
    const dir = mkdtempSync(join(tmpdir(), "el-faiss-"));
    const p = join(dir, "store.json");
    const s = await open(p);
    for (const t of ["alpha one", "beta two", "gamma three"]) await s.put(rec(t));
    const good = readFileSync(p, "utf8");
    expect(JSON.parse(good).records).toHaveLength(3);
    writeFileSync(p, good.slice(0, good.length - 25));
    await expect(s.put(rec("delta four"))).rejects.toBeInstanceOf(FaissSidecarCorruptError);
    const q = readdirSync(dir).filter((f) => f.includes(".corrupt-"));
    expect(q).toHaveLength(1);
    expect(readFileSync(join(dir, q[0]!), "utf8")).toBe(good.slice(0, good.length - 25));
  });
  it("only ENOENT reads as empty, writes leave no temp files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "el-faiss-"));
    const p = join(dir, "sub", "store.json");
    const s = await open(p);
    await s.put(rec("one"));
    expect(readdirSync(join(dir, "sub"))).toEqual(["store.json"]);
  });
  it("an ill-shaped but valid-JSON sidecar is also refused, not read as empty", async () => {
    const dir = mkdtempSync(join(tmpdir(), "el-faiss-"));
    const p = join(dir, "store.json");
    writeFileSync(p, '{"hello":1}');
    await expect(open(p)).rejects.toBeInstanceOf(FaissSidecarCorruptError);
  });
});
