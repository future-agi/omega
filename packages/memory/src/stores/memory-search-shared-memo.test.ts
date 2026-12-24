import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "./memory.js";
import type { MemoryQuery, MemoryRetrievalPolicy, MemorySearchResult } from "../types.js";

// Counts the token memos a search makes and the times it tokenizes one watched text, through the modules the store
// imports. Everything else runs unchanged.
const counts = vi.hoisted(() => ({
  memos: 0,
  watchedTokenized: 0,
  watched: undefined as string | undefined,
}));
vi.mock("../lexical/search-tokens.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lexical/search-tokens.js")>();
  return {
    ...actual,
    createMemorySearchTokens: () => {
      counts.memos += 1;
      return actual.createMemorySearchTokens();
    },
  };
});
vi.mock("../lexical/tokenize.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lexical/tokenize.js")>();
  return {
    ...actual,
    lexicalTokens: (value: string) => {
      if (value === counts.watched) counts.watchedTokenized += 1;
      return actual.lexicalTokens(value);
    },
  };
});

const NOW = "2026-10-31T12:00:00.000Z";
const OPTIONS = { embedder: null, selector: null, lexical: null, graph: false } as never;
const MUSEUMS = [
  "the Louvre in Paris",
  "the Prado in Madrid",
  "the Uffizi in Florence",
  "the Met in New York",
  "the Tate Modern in London",
];
const FRAMES = [
  "How many different years did I count across my life? A different one each time.",
  "I wonder how many different things I did across my life in total.",
  "How many different books did I read in total across my summers?",
  "In total how many different meals did I eat across my summers?",
];
const COUNT = "How many different museums did I visit across my trips?";

async function museumStore(workspaceId = "w") {
  const store = new InMemoryMemoryStore({ selector: null } as never);
  for (const [index, museum] of MUSEUMS.entries()) {
    await store.put({
      scope: "workspace",
      workspaceId,
      content: `One of the museums I went to was ${museum}, number ${index}.`,
      tags: [],
      importance: 0.5,
      sessionId: `s${index}`,
    } as never);
  }
  for (const frame of FRAMES)
    await store.put({
      scope: "workspace",
      workspaceId,
      content: frame,
      tags: [],
      importance: 0.5,
    } as never);
  return store;
}
const museumQuery = (
  text: string,
  retrieval: MemoryRetrievalPolicy,
  workspaceId = "w",
): MemoryQuery =>
  ({ scopes: ["workspace"], workspaceId, text, limit: 5, now: NOW, retrieval }) as never;
const rows = (results: readonly MemorySearchResult[]) =>
  results.map(({ record, score, reason, signals }) => [record.id, score, reason, signals]);

async function counted<T>(
  run: () => Promise<T>,
  watched?: string,
): Promise<{ value: T; memos: number; watchedTokenized: number }> {
  counts.memos = 0;
  counts.watchedTokenized = 0;
  counts.watched = watched;
  try {
    const value = await run();
    return { value, memos: counts.memos, watchedTokenized: counts.watchedTokenized };
  } finally {
    counts.watched = undefined;
  }
}

describe("one store search shares one token memo across its passes", () => {
  it("the hybrid leg builds the query's exact phrase once per pass, not once per record", async () => {
    const text = "seat approvals for the budget";
    const tokenizedFor = async (records: number) => {
      const store = new InMemoryMemoryStore(OPTIONS);
      for (let index = 0; index < records; index += 1) {
        await store.put({
          scope: "global",
          content: `record ${index} about seat approvals and the budget plan`,
          tags: [],
          importance: 0.5,
        });
      }
      const query: MemoryQuery = {
        text,
        scopes: ["global"],
        now: NOW,
        retrieval: { mode: "hybrid", strategy: "off" },
      };
      return (await counted(() => store.search(query), text)).watchedTokenized;
    };
    const few = await tokenizedFor(5),
      many = await tokenizedFor(40);
    expect(many).toBe(few); // the same count at 5 and 40 records: it does not grow with the records scored
    expect(few).toBeGreaterThan(0);
  });

  it.each([
    ["keyword", {}],
    ["hybrid", { mode: "hybrid" }],
  ] as const)(
    "an aggregate expansion's two passes share one token memo (%s)",
    async (_mode, policy) => {
      const store = await museumStore();
      const expanded = await counted(() =>
        store.search(museumQuery(COUNT, { ...policy, aggregateExpansion: true })),
      );
      expect(
        expanded.value.some(
          (result) => (result as { aggregateExpansion?: unknown }).aggregateExpansion !== undefined,
        ),
      ).toBe(true);
      expect(expanded.memos).toBe(1);
      const plain = await counted(() =>
        store.search(
          museumQuery("When did I go to the Louvre?", { ...policy, aggregateExpansion: true }),
        ),
      );
      expect(plain.memos).toBe(1);
    },
  );

  it("concurrent searches on two tenants' stores return what each returns alone", async () => {
    const left = await museumStore("w"),
      right = await museumStore("v");
    await right.put({
      scope: "workspace",
      workspaceId: "v",
      content: "The museums I went to also included the Rijksmuseum.",
      tags: [],
      importance: 0.9,
    } as never);
    const policy: MemoryRetrievalPolicy = { mode: "hybrid", aggregateExpansion: true };
    const alone = [
      rows(await left.search(museumQuery(COUNT, policy))),
      rows(await right.search(museumQuery(COUNT, policy, "v"))),
      rows(await left.search(museumQuery("When did I go to the Louvre?", policy))),
    ];
    const together = await Promise.all([
      left.search(museumQuery(COUNT, policy)),
      right.search(museumQuery(COUNT, policy, "v")),
      left.search(museumQuery("When did I go to the Louvre?", policy)),
    ]);
    expect(together.map(rows)).toEqual(alone);
  });
});

describe("hybrid tag and entity matches through the memo", () => {
  // Literal expectations, counted by hand from the query and the record, not read from another scorer.
  it("counts tag overlap with and without stemming", async () => {
    const store = new InMemoryMemoryStore(OPTIONS);
    await store.put({
      scope: "global",
      content: "unrelated words here",
      tags: ["Seats", "approval-flow"],
      importance: 0.5,
    });
    const overlap = async (retrieval: MemoryRetrievalPolicy) =>
      (
        await store.search({ text: "seat approvals flow", scopes: ["global"], now: NOW, retrieval })
      )[0]?.signals?.tagOverlap;
    expect(await overlap({ mode: "hybrid", strategy: "off" })).toBe(3); // seat, approv, flow
    expect(await overlap({ mode: "hybrid", strategy: "off", keywordStem: false })).toBe(1); // flow
  });

  it("matches entities from metadata, quoted and capitalized content, and tags", async () => {
    const store = new InMemoryMemoryStore(OPTIONS);
    await store.put({
      scope: "global",
      content: 'Met "Project Atlas" with Priya in Berlin',
      tags: ["berlin"],
      importance: 0.5,
      metadata: { entities: ["Acme"] },
    });
    const [hit] = await store.search({
      text: 'Where did Priya discuss "Project Atlas" with Acme?',
      scopes: ["global"],
      now: NOW,
      retrieval: { mode: "hybrid", strategy: "off" },
    });
    expect(hit?.signals?.matchedEntities).toEqual(["priya", "project atlas", "acme"]);
    expect(hit?.signals?.entityOverlap).toBe(3);
  });
});
