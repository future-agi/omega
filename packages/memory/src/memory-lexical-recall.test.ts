import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_LEXICAL_WEIGHT, lexicalLegCanDiscriminate } from "./memory-lexical-recall.js";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";
import type { MemoryScope } from "./types.js";

/**
 * The BM25 leg as wired into the runtime `MemoryStore`.
 *
 * The seam's contract is identical to the embedding and graph seams: additive, opt-in, and
 * byte-identical when off. The tests below assert the CAPABILITY (a rare decisive term now wins), the
 * NEUTRALITY (off ⇒ unchanged), and the GOVERNANCE (scope gating and statistical isolation).
 */

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-memlex-"));
  dirs.push(dir);
  return dir;
}

const TENANT = "ws-alpha";

function put(content: string, workspaceId: string = TENANT) {
  return {
    scope: "workspace" as MemoryScope,
    kind: "semantic" as const,
    workspaceId,
    content,
    tags: [] as string[],
    importance: 0.5
  };
}

function query(text: string, workspaceId: string = TENANT) {
  return {
    text,
    scopes: ["workspace"] as MemoryScope[],
    workspaceId,
    retrieval: { mode: "hybrid" as const },
    limit: 10
  };
}

/**
 * The corpus is built so flat token overlap gets it WRONG.
 *
 * Query: `net45 payment terms`. The ANSWER contains only the rare token `net45` — one of three query
 * tokens. Every distractor contains `payment` and `terms` — two of three. Under the existing law
 * (`matchedTokens.length * 1.6`) the distractors score 3.2 and the answer scores 1.6, so the answer
 * cannot be first no matter how decisive `net45` is. That is precisely the defect a rarity-weighted
 * leg exists to correct, and it is why this corpus is shaped this way rather than shaped to flatter.
 */
async function seed(store: InMemoryMemoryStore | FileMemoryStore): Promise<void> {
  await store.put(put("settlement with this vendor is net45 from receipt of goods"));
  await store.put(put("payment terms are reviewed each quarter by the standing committee"));
  await store.put(put("payment terms and payment schedules and payment approvals all changed"));
  await store.put(put("the handbook lists payment terms for every scheduled run"));
  await store.put(put("payment terms for contractors follow the standard rate table"));
}

describe("the BM25 leg on the record store", () => {
  it("OFF: no BM25 signal appears and the ranking is the pre-existing one", async () => {
    // `lexical: null` — the leg-off arm, spelled. Since `DEFAULT_MEMORY_LEXICAL_LEG` a bare store is
    // the leg-ON arm, so a bare store here would have tested the opposite of what the title says.
    const plain = new InMemoryMemoryStore({ lexical: null, encryption: false });
    await seed(plain);
    const hits = await plain.search(query("net45 payment terms"));
    for (const hit of hits) {
      expect(hit.signals?.bm25Score).toBeUndefined();
      expect(hit.reason ?? "").not.toMatch(/BM25/);
    }
    // The pre-existing law puts a two-common-token distractor first and the decisive record below it.
    // Recorded here so the "ON" test below is a measured DELTA rather than an unanchored assertion.
    expect(hits[0]?.record.content).not.toContain("net45");
  });

  it("ON: the rare decisive term wins, where flat overlap ranked it below the distractors", async () => {
    const plain = new InMemoryMemoryStore({ lexical: null, encryption: false });
    const lexical = new InMemoryMemoryStore({ lexical: true, encryption: false });
    await seed(plain);
    await seed(lexical);
    const withoutBm25 = await plain.search(query("net45 payment terms"));
    const withBm25 = await lexical.search(query("net45 payment terms"));
    expect(withoutBm25[0]?.record.content).not.toContain("net45");
    expect(withBm25[0]?.record.content).toContain("net45");
  });

  it("reports auditable diagnostics, including the size of the corpus its IDF used", async () => {
    const store = new InMemoryMemoryStore({ lexical: true, encryption: false });
    await seed(store);
    const hits = await store.search(query("net45"));
    const signals = hits[0]?.signals ?? {};
    expect(signals.bm25Score).toBeGreaterThan(0);
    expect(signals.bm25Weight).toBe(DEFAULT_LEXICAL_WEIGHT);
    expect(signals.bm25MatchedTerms).toContain("net45");
    expect(signals.bm25CorpusSize).toBe(5);
    expect(hits[0]?.reason).toMatch(/BM25 rarity-weighted match/);
  });

  it("is normalised into [0,1] before weighting, so it cannot swamp the bounded legs", async () => {
    const store = new InMemoryMemoryStore({ lexical: true, encryption: false });
    await seed(store);
    for (const hit of await store.search(query("payment terms net45 vendor invoice date quarter"))) {
      expect(hit.signals?.bm25Normalized).toBeLessThanOrEqual(1);
      expect(hit.signals?.bm25Weighted).toBeLessThanOrEqual(DEFAULT_LEXICAL_WEIGHT);
    }
  });

  it("re-admits a record whose ONLY signal is a rare term the keyword leg under-weighted", async () => {
    const store = new InMemoryMemoryStore({ lexical: true, encryption: false });
    await store.put(put("zzq7 is the reconciliation batch identifier"));
    await store.put(put("nothing relevant here"));
    const hits = await store.search(query("zzq7"));
    expect(hits[0]?.record.content).toContain("zzq7");
  });

  it("is bypassed for exact mode, exactly as the other legs are", async () => {
    const store = new InMemoryMemoryStore({ lexical: true, encryption: false });
    await seed(store);
    const hits = await store.search({
      ...query("net45"),
      retrieval: { mode: "exact" as const }
    });
    for (const hit of hits) {
      expect(hit.signals?.bm25Score).toBeUndefined();
    }
  });

  it("honours a tuned weight and tuned Okapi constants", async () => {
    const store = new InMemoryMemoryStore({ lexical: { weight: 9, k1: 2, b: 0.5 } });
    await seed(store);
    const hits = await store.search(query("net45"));
    expect(hits[0]?.signals?.bm25Weight).toBe(9);
  });

  it("works on the FileMemoryStore, and leaves the on-disk document untouched", async () => {
    const dir = await tempDir();
    const plainPath = path.join(dir, "plain.json");
    const lexicalPath = path.join(dir, "lexical.json");
    const plain = new FileMemoryStore(plainPath, { lexical: null, encryption: false });
    const lexical = new FileMemoryStore(lexicalPath, { lexical: true, encryption: false });
    await seed(plain);
    await seed(lexical);
    const { readFile } = await import("node:fs/promises");
    const normalise = (raw: string): string =>
      raw.replace(/"(id|createdAt|updatedAt|memoryId)":\s*"[^"]*"/g, '"$1": "<x>"');
    expect(normalise(await readFile(lexicalPath, "utf8"))).toBe(normalise(await readFile(plainPath, "utf8")));
    expect((await lexical.search(query("net45 payment terms")))[0]?.record.content).toContain("net45");
  });
});

describe("GOVERNANCE — the BM25 leg inherits the store's tenancy, twice", () => {
  it("cannot return another tenant's record", async () => {
    const store = new InMemoryMemoryStore({ lexical: true, encryption: false });
    await store.put(put("the launch codename is BLUEHERON42", "ws-secret"));
    await store.put(put("nothing to see", TENANT));
    const hits = await store.search(query("BLUEHERON42", TENANT));
    expect(hits.some((hit) => hit.record.content.includes("BLUEHERON42"))).toBe(false);
  });

  it("another tenant's corpus cannot move this tenant's ranking — the statistical boundary", async () => {
    // Identical tenant-A corpus and identical query in both stores; the neighbour differs enormously.
    // If IDF were global, the loud neighbour would deflate `payment`/`terms` and change A's order.
    const quiet = new InMemoryMemoryStore({ lexical: true, encryption: false });
    const loud = new InMemoryMemoryStore({ lexical: true, encryption: false });
    for (const store of [quiet, loud]) {
      await seed(store);
    }
    await quiet.put(put("a single unrelated note", "ws-neighbour"));
    for (let index = 0; index < 300; index += 1) {
      await loud.put(put(`payment terms net45 invoice ${index} for the neighbour tenant`, "ws-neighbour"));
    }
    const quietHits = await quiet.search(query("net45 payment terms"));
    const loudHits = await loud.search(query("net45 payment terms"));
    expect(loudHits.map((hit) => hit.record.content)).toEqual(quietHits.map((hit) => hit.record.content));
    expect(loudHits.map((hit) => hit.signals?.bm25Score)).toEqual(quietHits.map((hit) => hit.signals?.bm25Score));
    expect(loudHits[0]?.signals?.bm25CorpusSize).toBe(5);
  });

  it("a deleted record stops contributing to df instead of ranking from beyond the grave", async () => {
    const store = new InMemoryMemoryStore({ lexical: true, encryption: false });
    const doomed = await store.put(put("escalation threshold escalation threshold"));
    await store.put(put("escalation threshold is documented here"));
    await store.search(query("escalation"));
    expect(await store.delete(doomed.id)).toBe(true);
    const hits = await store.search(query("escalation threshold"));
    expect(hits.map((hit) => hit.record.id)).not.toContain(doomed.id);
    expect(hits[0]?.signals?.bm25CorpusSize).toBe(1);
  });
});

/**
 * THE PREMISE GATE.
 *
 * The leg is paid for one thing: that terms differ in rarity. These tests pin the corpora where that
 * premise does not hold, because that is where defaulting the leg on inverted a ranking — a record
 * stuffed with the query's common words beat a record the caller had marked decisive with
 * `entityWeight: 8` (`memory-learning.test.ts`), and the inversion survived every reweighting.
 */
describe("the BM25 leg withholds itself when the corpus cannot express rarity", () => {
  it("is silent when every earnable term shares one document frequency", async () => {
    // Two records, and each of `alpha`/`beta`/`gamma` sits in exactly one of them: df is 1 for all
    // three, which on a two-document corpus is simultaneously the RAREST and the COMMONEST a term can
    // be. `idf` is then a constant, it factors out of every score, and what BM25 ranks by is how many
    // query terms a record matched — which the keyword leg has already been paid for.
    const store = new InMemoryMemoryStore({ lexical: true, encryption: false });
    await store.put(put("alpha beta gamma appear together in this record"));
    await store.put(put("delta epsilon are unrelated to the others entirely"));
    for (const hit of await store.search(query("alpha beta gamma"))) {
      expect(hit.signals?.bm25Score).toBeUndefined();
      expect(hit.reason ?? "").not.toMatch(/BM25/);
    }
  });

  it("speaks again as soon as ONE more record makes the terms differ in rarity", async () => {
    // Same query, same first two records; the third holds `alpha` only, so df(alpha)=2 against
    // df(beta)=df(gamma)=1. Nothing about the query or the answer changed — only whether the corpus
    // can tell its terms apart. That is the whole condition, and it is not a size threshold.
    const store = new InMemoryMemoryStore({ lexical: true, encryption: false });
    await store.put(put("alpha beta gamma appear together in this record"));
    await store.put(put("delta epsilon are unrelated to the others entirely"));
    await store.put(put("alpha on its own in a third record about other matters"));
    const hits = await store.search(query("alpha beta gamma"));
    expect(hits[0]?.signals?.bm25Score).toBeGreaterThan(0);
  });

  it("still speaks on a ONE-record store, where there is no order to distort", async () => {
    // The rarities are trivially uniform here too, but abstaining would buy no correctness — an
    // additive leg cannot mis-rank a single result — and would cost the diagnostics on the smallest
    // store there is. The rule fires where it can do work and nowhere else.
    const store = new InMemoryMemoryStore({ lexical: true, encryption: false });
    await store.put(put("the only record, holding net45 payment terms"));
    const hits = await store.search(query("net45 payment terms"));
    expect(hits[0]?.signals?.bm25Score).toBeGreaterThan(0);
  });

  it("still speaks when only ONE query term is earnable, whatever the corpus size", async () => {
    // One earnable term leaves nothing to double-count: every matcher gets `keywordOverlap: 1` from
    // the flat leg, so BM25's term-frequency saturation and length normalisation are the only things
    // separating them and are information the flat leg does not have.
    const store = new InMemoryMemoryStore({ lexical: true, encryption: false });
    await store.put(put("zzq7 is the reconciliation batch identifier"));
    await store.put(put("nothing relevant here at all"));
    const hits = await store.search(query("zzq7 unheardofterm"));
    expect(hits[0]?.signals?.bm25Score).toBeGreaterThan(0);
  });

  it("the rule itself: exactly one distinct rarity over two or more earnable terms, on a real corpus", () => {
    // A truth table rather than a probe of the store, so the condition is readable in one place.
    expect(lexicalLegCanDiscriminate(5, 3, 1)).toBe(false); // the inversion case
    expect(lexicalLegCanDiscriminate(5, 3, 2)).toBe(true); // rarity varies -> the premise holds
    expect(lexicalLegCanDiscriminate(5, 1, 1)).toBe(true); // one earnable term -> nothing to double-count
    expect(lexicalLegCanDiscriminate(1, 4, 1)).toBe(true); // one record -> no order to distort
    expect(lexicalLegCanDiscriminate(2, 5, 1)).toBe(false); // memory-learning.test.ts, exactly
  });
});
