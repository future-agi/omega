// F1 answer-support-gate imperative opener hardening + lexicalWhenUnembedded store option tests.
// Synthetic fixtures only, zero benchmark names.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  hasAnswerSubjectSupport,
  hasCalendarWeakAnswerSubjectSupport,
  hasJointAnswerSubjectSupport
} from "./index.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("F1 answer-support-gate imperative opener hardening", () => {
  const OPENERS = [
    "Summarize", "Compare", "Order", "Arrange", "Calculate", "Write", "Explain", "Follow",
    "Based", "Earlier", "Before", "After", "Between", "Include", "Keep", "Use",
    "Recap", "Outline", "Describe", "Review"
  ] as const;

  it.each(OPENERS)("sentence-initial opener %s does not trigger false grounded-no-support", (opener) => {
    const memory = "The observatory survey milestones finished ahead of the seasonal quota.";
    expect(hasAnswerSubjectSupport(`${opener} the observatory survey milestones.`, [memory])).toBe(true);
    expect(hasCalendarWeakAnswerSubjectSupport(`${opener} the observatory survey milestones in March.`, [memory])).toBe(true);
  });

  it("handles second-sentence imperative openers while strictly rejecting unmentioned proper nouns", () => {
    const memory = "The observatory survey milestones finished ahead of schedule.";
    expect(hasAnswerSubjectSupport("Order the observatory milestones chronologically. Include exact dates.", [memory])).toBe(true);
    expect(hasAnswerSubjectSupport("Summarize the observatory milestones. Keep dates concise. Use bullet form.", [memory])).toBe(true);

    // Strict unmentioned-entity abstention stays intact.
    expect(hasAnswerSubjectSupport("Summarize Zilta's observatory report.", [memory])).toBe(false);
    expect(hasAnswerSubjectSupport("Compare Vaelor Observatory and Nera Lab.", ["Vaelor Observatory is in Port Lumen."])).toBe(false);
    expect(hasJointAnswerSubjectSupport("Compare Vaelor Observatory and Nera Lab.", ["Vaelor Observatory is in Port Lumen."])).toBe(false);
    expect(hasCalendarWeakAnswerSubjectSupport("Describe Zilta's March itinerary.", [memory])).toBe(false);
  });

  it("preserves mid-sentence title anchors and mid-sentence noun cues", () => {
    // Mid-sentence title keeps capitalized opener word intact.
    expect(hasAnswerSubjectSupport("Did I read Before Dusk?", ["I read Dusk Over Harbor."])).toBe(false);
    expect(hasAnswerSubjectSupport("Did I read Before Dusk?", ["I read Before Dusk yesterday."])).toBe(true);

    // Mid-sentence noun cues ("order", "review") still act as weak content cues.
    expect(hasAnswerSubjectSupport("Where is my order?", ["Your order shipped Monday."])).toBe(true);
    expect(hasAnswerSubjectSupport("When is the review?", ["The review starts Friday."])).toBe(true);
    expect(hasAnswerSubjectSupport("Summarize our garden layout.", ["I like to summarize novels."])).toBe(false);
  });
});

describe("lexicalWhenUnembedded store option", () => {
  const shortTarget = "Kestrel beacon frequency is 418 MHz.";
  const longNoisy = `Log entry about routine checks. ${"General weather and harbor tide status notes. ".repeat(40)}Mentions kestrel beacon once at the end.`;
  // "kestrel" is rare (2 docs) and "beacon" is common (5 docs), so BM25 IDF discriminates and length normalization applies.
  const backgroundNotes = [
    "Harbor beacon lantern check finished on Monday.",
    "South jetty beacon battery inspection passed.",
    "East channel beacon light log updated.",
    "North pier crane calibration finished on Tuesday.",
    "Dockside tide gauge reading archived.",
    "Cargo berth inventory report signed."
  ];
  const hasBm25Signal = (rows: ReadonlyArray<{ readonly signals?: { readonly bm25Score?: number } }>): boolean =>
    rows.some((row) => typeof row.signals?.bm25Score === "number");

  async function seedStore(store: InMemoryMemoryStore | FileMemoryStore) {
    for (const content of backgroundNotes) {
      await store.put({ scope: "user", ownerId: "u1", content, tags: [], importance: 0.5 });
    }
    const noisy = await store.put({ scope: "user", ownerId: "u1", content: longNoisy, tags: [], importance: 0.5 });
    const target = await store.put({ scope: "user", ownerId: "u1", content: shortTarget, tags: [], importance: 0.5 });
    return { noisy, target };
  }

  it("activates BM25 length normalization on InMemoryMemoryStore and FileMemoryStore when unembedded", async () => {
    const unembedded = new InMemoryMemoryStore({ embedder: null, selector: null, lexicalWhenUnembedded: true });
    const { noisy, target } = await seedStore(unembedded);

    const hits = await unembedded.search({ text: "kestrel beacon", scopes: ["user"], ownerId: "u1", limit: 5 });
    expect(hasBm25Signal(hits)).toBe(true);
    expect(hits[0]!.record.id).toBe(target.id);
    expect(hits[0]!.score).toBeGreaterThan(hits.find((h) => h.record.id === noisy.id)!.score);

    // Same on FileMemoryStore.
    const dir = await mkdtemp(path.join(tmpdir(), "omega-lex-unembedded-"));
    dirs.push(dir);
    const fileStore = new FileMemoryStore(path.join(dir, "store.json"), {
      embedder: null,
      selector: null,
      encryption: false,
      lexicalWhenUnembedded: true
    });
    const { target: fileTarget } = await seedStore(fileStore);
    const fileHits = await fileStore.search({ text: "kestrel beacon", scopes: ["user"], ownerId: "u1", limit: 5 });
    expect(hasBm25Signal(fileHits)).toBe(true);
    expect(fileHits[0]!.record.id).toBe(fileTarget.id);
  });

  it("stays byte-identical when off/false/inherited/accessor, honors explicit lexical: false, and stays off when embedded", async () => {
    const query = { text: "kestrel beacon", scopes: ["user"] as const, ownerId: "u1", limit: 5 };
    const run = async (opts: object) => {
      const s = new InMemoryMemoryStore({ embedder: null, selector: null, ...opts } as never);
      await seedStore(s);
      const rows = await s.search({ ...query, scopes: ["user"] });
      expect(hasBm25Signal(rows)).toBe(false);
      return rows.map((h) => ({ content: h.record.content, score: h.score }));
    };

    const baseline = await run({});
    expect(await run({ lexicalWhenUnembedded: false })).toEqual(baseline);
    expect(await run({ lexicalWhenUnembedded: true, lexical: false })).toEqual(baseline);
    expect(await run({ lexicalWhenUnembedded: true, lexical: null })).toEqual(baseline);

    const inheritedOpts = Object.assign(Object.create({ lexicalWhenUnembedded: true }), { embedder: null, selector: null });
    const sInh = new InMemoryMemoryStore(inheritedOpts);
    await seedStore(sInh);
    const inhRows = await sInh.search({ text: "kestrel beacon", scopes: ["user"], ownerId: "u1", limit: 5 });
    expect(hasBm25Signal(inhRows)).toBe(false);
    expect(inhRows.map((h) => ({ content: h.record.content, score: h.score }))).toEqual(baseline);

    const getter = vi.fn(() => { throw new Error("lexicalWhenUnembedded getter ran"); });
    const accOpts = Object.defineProperty({ embedder: null, selector: null }, "lexicalWhenUnembedded", { enumerable: true, get: getter });
    const sAcc = new InMemoryMemoryStore(accOpts as never);
    expect(getter).not.toHaveBeenCalled();
    await seedStore(sAcc);
    const accRows = await sAcc.search({ text: "kestrel beacon", scopes: ["user"], ownerId: "u1", limit: 5 });
    expect(hasBm25Signal(accRows)).toBe(false);

    // When an embedder is installed, lexicalWhenUnembedded does NOT add BM25 on top.
    const fakeEmbedder = { id: "stub-embedder", embed: async (_text: string) => [1, 0] };
    const withEmbedOnly = new InMemoryMemoryStore({ embedder: fakeEmbedder, selector: null });
    const withEmbedAndFlag = new InMemoryMemoryStore({ embedder: fakeEmbedder, selector: null, lexicalWhenUnembedded: true });
    await seedStore(withEmbedOnly);
    await seedStore(withEmbedAndFlag);
    const rA = await withEmbedOnly.search({ text: "kestrel beacon", scopes: ["user"], ownerId: "u1", limit: 5 });
    const rB = await withEmbedAndFlag.search({ text: "kestrel beacon", scopes: ["user"], ownerId: "u1", limit: 5 });
    expect(hasBm25Signal(rB)).toBe(false);
    expect(rB.map((h) => h.score)).toEqual(rA.map((h) => h.score));
  });
});
