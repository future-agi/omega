/**
 * A learned lesson keeps the ids it points to: an id of plain digits is not masked as a card number, while a card number
 * in the lesson, in a tag or in the person's own metadata still is. Synthetic values only.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { luhnValid, scanSecretsAndPii } from "@omega/memory";
import { describe, expect, it } from "vitest";
import { FileLearningStore, InMemoryLearningStore, type LearningStore } from "./learning.js";
import { SqliteLearningStore } from "./sqlite.js";

/** An id of `length` digits that passes the card check. */
function cardShapedId(length: number): string {
  const stem = "4".padEnd(length - 1, "1");
  for (let last = 0; last < 10; last += 1) if (luhnValid(`${stem}${last}`)) return `${stem}${last}`;
  throw new Error("no check digit");
}
const IDS = [13, 14, 15, 16, 17, 18, 19].map(cardShapedId);
const CARD = "4242 4242 4242 4242";
const MASK = "[REDACTED:pii.credit-card]";
const lesson = (content = "Deploy the staging lane before noon", tags: string[] = []) => ({
  agentId: "a1",
  scope: "agent" as const,
  status: "candidate" as const,
  content,
  confidence: 0.7,
  evidenceCount: 1,
  tags,
});

const file = (name: string): string =>
  path.join(mkdtempSync(path.join(tmpdir(), "omega-links-")), name);
const STORES: ReadonlyArray<readonly [string, () => Promise<LearningStore>]> = [
  ["in-memory", async () => new InMemoryLearningStore()],
  ["file", async () => new FileLearningStore(file("lessons.json"))],
  ["sqlite", () => SqliteLearningStore.open(file("lessons.db"))],
];

describe.each(STORES)("%s learning store", (_name, open) => {
  it("saves, lists, changes and forgets a lesson by an id of digits, with the ids it points to", async () => {
    const store = await open();
    for (const id of IDS) {
      expect(scanSecretsAndPii(id).map((finding) => finding.detector)).toContain("pii.credit-card");
      const links = { sourceTraceId: id, sourceRunIds: [id, "run_b"], suiteId: id };
      const saved = await store.capture({ ...lesson(), metadata: links });
      expect(saved.metadata).toEqual(links);

      await store.update({ ...saved, id });
      await store.update({ ...saved, id, content: "Deploy after noon" });
      const held = (await store.list("a1")).find((item) => item.id === id);
      expect(held).toMatchObject({ id, content: "Deploy after noon", metadata: links });
      expect(await store.delete!(id)).toBe(true);
      expect((await store.list("a1")).some((item) => item.id === id)).toBe(false);
    }
  });

  it("still changes and forgets a lesson whose link was masked by an older version", async () => {
    const store = await open();
    const saved = await store.capture({ ...lesson(), metadata: { sourceTraceId: MASK } });
    const changed = await store.update({ ...saved, id: IDS[3]!, content: "Deploy after noon" });
    expect(changed).toMatchObject({ id: IDS[3], metadata: { sourceTraceId: MASK } });
    expect(await store.delete!(IDS[3]!)).toBe(true);
    expect((await store.list("a1")).map((item) => item.id)).toEqual([saved.id]);
  });

  it("still masks a card number in the text, a tag and the person's own metadata", async () => {
    const store = await open();
    const saved = await store.capture({
      ...lesson(`Paid with ${CARD}`, [CARD]),
      metadata: {
        id: IDS[3]!,
        note: CARD,
        ticket: { id: IDS[3]!, sourceTraceId: IDS[3]! },
        sourceTraceId: { id: IDS[3]! },
        sourceTraceIds: [{ sourceTraceId: IDS[3]! }],
      },
    });
    expect(saved.content).toBe(`Paid with ${MASK}`);
    expect(saved.tags).toEqual([MASK]);
    expect(saved.metadata).toMatchObject({
      id: MASK,
      note: MASK,
      ticket: { id: MASK, sourceTraceId: MASK },
      sourceTraceId: { id: MASK },
      sourceTraceIds: [{ sourceTraceId: MASK }],
    });
    expect(JSON.stringify(await store.list("a1"))).not.toContain(IDS[3]);
  });

  it("still leaves out a key and masks an email address in a field that points to a record", async () => {
    const store = await open();
    const key = ["ghp", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("_");
    const saved = await store.capture({
      ...lesson(),
      metadata: { sourceTraceId: key, suiteId: "ada@example.com", sourceRunIds: [key, "run_b"] },
    });
    expect(saved.metadata).toMatchObject({
      suiteId: "[REDACTED:pii.email]",
      sourceRunIds: ["run_b"],
    });
    expect(JSON.stringify(await store.list("a1"))).not.toContain(key);
  });
});
