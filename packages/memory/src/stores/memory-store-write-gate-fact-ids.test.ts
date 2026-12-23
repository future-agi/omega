/**
 * A conversation fact keeps the ids it is made of: an id of plain digits is not masked as a card or phone number, while the
 * same digits in the words of the fact still are. Synthetic values only.
 */
import { describe, expect, it } from "vitest";
import { luhnValid } from "../guards/index.js";
import type { JsonObject, MemoryRecord } from "../types.js";
import { InMemoryMemoryStore } from "./memory.js";
import { maskedMemoryWrite } from "./memory-store-write-gate.js";

/** An id of `length` digits that passes the card check. */
function cardShapedId(length: number): string {
  const stem = "4".padEnd(length - 1, "1");
  for (let last = 0; last < 10; last += 1) if (luhnValid(`${stem}${last}`)) return `${stem}${last}`;
  throw new Error("no check digit");
}
const IDS = [13, 14, 15, 16, 17, 18, 19].map(cardShapedId);
const CARD = "4242424242424242";
const AT = "2026-01-01T00:00:00.000Z";

type Subject = readonly [conversation: string, kind: string, who: string];
/** The metadata of a fact as the extractor writes it. */
function factOf(subject: Subject, event: unknown, object = "tea", name = "Ada"): JsonObject {
  const subjectId = JSON.stringify(subject);
  return {
    version: 1,
    subjectId,
    subject: name,
    relation: "likes",
    object,
    assertionStatus: "asserted",
    negated: false,
    canonicalKey: JSON.stringify([
      "omega-conversation-fact/v1",
      subjectId,
      "likes",
      object,
      event,
      "asserted",
      false,
      "semantic",
    ]),
    participants: subject[1] === "participant" ? [{ id: subject[2], name }] : [],
  };
}
const record = (fact: JsonObject): MemoryRecord => ({
  id: "mem_fact",
  scope: "workspace",
  workspaceId: "ws",
  kind: "semantic",
  content: "Ada likes tea",
  tags: [],
  importance: 0.5,
  metadata: { fact },
  createdAt: AT,
  updatedAt: AT,
});

/** The fact a `put` stores, and what an exact import of the same record does. */
async function storedFact(fact: JsonObject): Promise<{
  readonly fact: JsonObject;
  readonly masked: readonly string[];
  readonly imported: boolean;
}> {
  const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...input } = record(fact);
  const saved = await new InMemoryMemoryStore().put(input);
  const imported = await new InMemoryMemoryStore()
    .importPortableState({ blocks: [], links: [], operations: [], records: [record(fact)] })
    .then(
      () => true,
      () => false,
    );
  return {
    fact: saved.metadata!.fact as JsonObject,
    masked: maskedMemoryWrite(saved)?.fields ?? [],
    imported,
  };
}

describe("the ids in a conversation fact", () => {
  it.each(IDS)(
    "keeps the id %s of a conversation, a participant, a session, a turn and a record",
    async (id) => {
      const events: readonly unknown[] = [
        null,
        JSON.stringify([id, id]),
        JSON.stringify(["last week", null, id]),
        JSON.stringify([id, [[id, 0, 3, "tea"]]]),
      ];
      for (const event of events) {
        for (const subject of [
          [id, "participant", id],
          [id, "assistant", id],
          [id, "mention", "ada"],
        ] as const) {
          const fact = factOf(subject, event);
          expect(await storedFact(fact)).toEqual({ fact, masked: [], imported: true });
        }
      }
    },
  );

  it("still masks a card number in the words of the fact, wherever they stand", async () => {
    const id = IDS[3]!;
    const cases: ReadonlyArray<readonly [JsonObject, readonly string[]]> = [
      [
        factOf([id, "participant", id], null, CARD),
        ["metadata.fact.object", "metadata.fact.canonicalKey"],
      ],
      [
        factOf([id, "participant", id], null, "tea", CARD),
        ["metadata.fact.subject", "metadata.fact.participants"],
      ],
      [
        factOf([id, "mention", CARD], null),
        ["metadata.fact.canonicalKey", "metadata.fact.subjectId"],
      ],
      [
        factOf([id, "participant", id], JSON.stringify([`paid ${CARD}`, null, id])),
        ["metadata.fact.canonicalKey"],
      ],
      [
        factOf([id, "assistant", id], JSON.stringify([id, [[id, 0, 3, CARD]]])),
        ["metadata.fact.canonicalKey"],
      ],
    ];
    for (const [fact, fields] of cases) {
      const stored = await storedFact(fact);
      expect(JSON.stringify(stored.fact)).not.toContain(CARD);
      expect([...stored.masked].sort()).toEqual([...fields].sort());
      expect(stored.imported).toBe(false);
    }
  });

  it.each([0, 5, 6, 7])(
    "still masks a card number a program puts in place %i of a key, and refuses its exact import",
    async (place) => {
      const id = IDS[3]!;
      const fact = factOf([id, "participant", id], JSON.stringify([id, id]));
      const key = JSON.parse(fact.canonicalKey as string) as unknown[];
      for (const card of [CARD, Number(CARD), `card ${CARD}`]) {
        key[place] = card;
        const stored = await storedFact({ ...fact, canonicalKey: JSON.stringify(key) });
        expect(stored.fact.canonicalKey).not.toContain(CARD);
        expect(stored.masked).toEqual(["metadata.fact.canonicalKey"]);
        expect(stored.imported).toBe(false);
      }
    },
  );

  it("still masks the digits in a subject or key that is not in the extractor's form", async () => {
    const id = IDS[3]!;
    for (const subjectId of [
      id,
      JSON.stringify([id]),
      JSON.stringify([id, "other", "ada"]),
      `{"id":"${id}"}`,
    ]) {
      const stored = await storedFact({
        ...factOf(["c", "mention", "ada"], null),
        subjectId,
        canonicalKey: subjectId,
      });
      expect(JSON.stringify([stored.fact.subjectId, stored.fact.canonicalKey])).not.toContain(id);
      expect(stored.imported).toBe(false);
    }
  });

  it("still imports, changes and erases a fact whose ids were masked by an older version", async () => {
    const mask = "[REDACTED:pii.credit-card]";
    const fact = factOf([mask, "participant", mask], JSON.stringify([mask, mask]));
    const store = new InMemoryMemoryStore();
    await store.importPortableState({
      blocks: [],
      links: [],
      operations: [],
      records: [record(fact)],
    });
    expect(
      (await store.update("mem_fact", { content: "Ada likes green tea" }))?.metadata?.fact,
    ).toEqual(fact);
    expect(await store.delete("mem_fact")).toBe(true);
    expect(await store.list()).toEqual([]);
  });

  it("still refuses a key and masks an email address used as an id", async () => {
    const key = ["ghp", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("_");
    await expect(storedFact(factOf([key, "mention", "ada"], null))).rejects.toMatchObject({
      code: "MEMORY_WRITE_BLOCKED",
    });
    const stored = await storedFact(factOf([IDS[3]!, "participant", "ada@example.com"], null));
    expect(JSON.stringify(stored.fact)).not.toContain("ada@example.com");
    expect(stored.imported).toBe(false);
  });
});
