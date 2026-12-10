import { describe, expect, it } from "vitest";
import { bm25Tokenize, createBm25Index } from "./bm25.js";
import { InMemoryMemoryStore } from "../stores/memory.js";
import type { MemoryScope } from "../types.js";

const TENANT = "ws-unicode";

function put(content: string) {
  return { scope: "workspace" as MemoryScope, kind: "semantic" as const, workspaceId: TENANT, content, tags: [] as string[], importance: 0.5 };
}

function query(text: string) {
  return { text, scopes: ["workspace"] as MemoryScope[], workspaceId: TENANT, retrieval: { mode: "hybrid" as const }, limit: 10 };
}

describe("lexical tokenization is Unicode-aware", () => {
  it("keeps ASCII tokenization exactly as it was", () => {
    expect(bm25Tokenize("Net45 payment-terms, Q3_report!")).toEqual(["net45", "payment", "terms", "q3_report"]);
  });

  it("folds Latin diacritics, so café and cafe are one term", () => {
    expect(bm25Tokenize("Café Zürich naïve")).toEqual(["cafe", "zurich", "naive"]);
  });

  it("keeps words in scripts outside ASCII instead of dropping them", () => {
    expect(bm25Tokenize("नमस्ते दुनिया")).toEqual(["नमस्ते", "दुनिया"]);
    expect(bm25Tokenize("Привет мир")).toEqual(["привет", "мир"]);
  });

  it("splits unspaced scripts into overlapping character pairs", () => {
    expect(bm25Tokenize("東京都")).toEqual(["東京", "京都"]);
    expect(bm25Tokenize("東")).toEqual(["東"]);
    expect(bm25Tokenize("go東京go")).toEqual(["go", "東京", "go"]);
  });

  it("keeps voiced kana, the long-vowel mark and 々 inside their run", () => {
    expect(bm25Tokenize("データベース")).toEqual(["デー", "ータ", "タベ", "ベー", "ース"]);
    expect(bm25Tokenize("ガス")).toEqual(["ガス"]);
    expect(bm25Tokenize("ください")).toEqual(["くだ", "ださ", "さい"]);
    expect(bm25Tokenize("人々")).toEqual(["人々"]);
    // A half-width katakana word folds to the full-width one, voicing included.
    expect(bm25Tokenize("ﾃﾞｰﾀ")).toEqual(["デー", "ータ"]);
  });

  it("recall finds Japanese, Hindi and accented records from their own words", async () => {
    const store = new InMemoryMemoryStore({ lexical: null });
    await store.put(put("請求書は東京都の本社に送ってください"));
    await store.put(put("बिल मुंबई कार्यालय को भेजें"));
    await store.put(put("Meet at the café on Rue Lepic"));
    await store.put(put("payment terms are net45"));

    const japanese = await store.search(query("東京都"));
    expect(japanese[0]?.record.content).toContain("東京都");
    const hindi = await store.search(query("मुंबई कार्यालय"));
    expect(hindi[0]?.record.content).toContain("मुंबई");
    const accented = await store.search(query("cafe"));
    expect(accented[0]?.record.content).toContain("café");
  });

  it("recall finds a katakana word's record, not another katakana record", async () => {
    const store = new InMemoryMemoryStore({ lexical: null });
    await store.put(put("データベースのバックアップは毎晩です"));
    await store.put(put("ガスの請求書を送ってください"));
    await store.put(put("サーバーのログを確認する"));

    const hits = await store.search(query("データベース"));
    expect(hits[0]?.record.content).toContain("データベース");
    expect(hits.map((hit) => hit.record.content).some((content) => content.includes("サーバー"))).toBe(false);
  });
});

describe("Porter stemming on the BM25 leg is opt-in", () => {
  it("off by default: seat and seats are different terms", () => {
    const index = createBm25Index();
    index.add("a", "two seats by the window");
    expect(index.score("seat", new Set(["a", "b"])).map((hit) => hit.id)).toEqual([]);
  });

  it("with stem: true, seat matches seats", () => {
    const index = createBm25Index({ stem: true });
    index.add("a", "two seats by the window");
    index.add("b", "a table for four");
    expect(index.score("seat", new Set(["a", "b"])).map((hit) => hit.id)).toEqual(["a"]);
  });

  it("the store's lexical option carries it", async () => {
    const store = new InMemoryMemoryStore({ lexical: { stem: true } });
    await store.put(put("we booked two seats by the window"));
    await store.put(put("the table is for four people"));
    const hits = await store.search(query("seat"));
    expect(hits[0]?.record.content).toContain("seats");
  });
});
