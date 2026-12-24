/**
 * A conversation whose ids are plain digits gives its facts, as one with any other ids does. Before, every fact of it was
 * dropped as personal data. Synthetic values only.
 */
import { describe, expect, it } from "vitest";
import { scanSecretsAndPii } from "../guards/index.js";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { verifiablyDeleteMemory } from "../memory-deletion.js";
import { conversationFactScreenCounts, ingestMemoryConversation } from "./pipeline.js";
import type { ConversationFactWriter } from "./index.js";

const ID = "4111111111111111";
const CARD = "4242424242424242";
const PHONE_ID = "+15555550123";

const writer =
  (object: string): ConversationFactWriter =>
  async (input) => {
    const source = input.sources[0]!;
    return {
      facts: [
        {
          subject: "Bea",
          subjectId: input.participants[0]!.id,
          relation: "drinks",
          object,
          content: `Bea drinks ${object}.`,
          kind: "semantic",
          assertionStatus: "asserted",
          negated: false,
          event: true,
          supports: [
            {
              recordId: source.recordId,
              start: source.start,
              end: source.end,
              quote: source.content,
            },
          ],
        },
      ],
    };
  };

async function ingest(
  ids: { readonly conversation: string; readonly participant: string },
  object = "green tea",
) {
  const store = new InMemoryMemoryStore({ embedder: null });
  const receipt = await ingestMemoryConversation(
    {
      conversationId: ids.conversation,
      sessionId: ids.conversation,
      binding: { scope: "session", sessionId: "tenant-session", orgId: "org" },
      participants: [{ id: ids.participant, name: "Bea" }],
      turns: [
        {
          turnId: ids.conversation,
          turnIndex: 0,
          speaker: ids.participant,
          role: "user",
          content: "I drink green tea.",
        },
      ],
    },
    { store, factWriter: writer(object) },
  );
  return { store, receipt };
}

describe("a conversation with ids of plain digits", () => {
  it("keeps its facts, and an erase of the turn by its id takes them with it", async () => {
    expect(scanSecretsAndPii(ID)).toHaveLength(1);
    expect(scanSecretsAndPii(PHONE_ID).length).toBeGreaterThan(0);
    const { store, receipt } = await ingest({ conversation: ID, participant: PHONE_ID });
    expect(conversationFactScreenCounts(receipt.rawRecords)).toBeUndefined();
    expect(receipt.factRecords).toHaveLength(1);
    const fact = (await store.list()).find((held) => held.metadata?.fact !== undefined)!;
    expect(fact.metadata!.fact).toMatchObject({
      subjectId: JSON.stringify([ID, "participant", PHONE_ID]),
      participants: [{ id: PHONE_ID }],
    });

    await verifiablyDeleteMemory(store, receipt.rawRecords[0]!.id);
    expect((await store.list()).filter((held) => held.metadata?.fact !== undefined)).toEqual([]);
  });

  it("still drops a fact that holds a card number", async () => {
    const { store, receipt } = await ingest({ conversation: ID, participant: "bea" }, CARD);
    expect(receipt.factRecords).toEqual([]);
    expect(conversationFactScreenCounts(receipt.rawRecords)).toEqual({
      factsDroppedPersonalData: 1,
      factsRefusedSecret: 0,
    });
    expect(JSON.stringify(await store.list())).not.toContain(CARD);
  });
});
