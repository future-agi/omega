/** A dream keeps the memories of different people apart: nothing it writes holds the words of anybody but the owner it names. */
import { describe, expect, it } from "vitest";
import { ownField } from "../internal/own-fields.js";
import { InMemoryMemoryStore } from "../stores/memory.js";
import type { MemoryRecord } from "../types.js";
import { DreamingEngine } from "./engine.js";
/** An owner, and a word that only this owner's memories hold. "-" and the empty text are not the same as no owner. */
const OWNERS = [
  ["dana", "danaword"],
  ["lee", "leeword"],
  ["-", "dashword"],
  ["", "emptyword"],
  [undefined, "sharedword"],
] as const;
const WORDS = OWNERS.map(([, word]) => word);
const PLACES: Readonly<Record<string, Partial<MemoryRecord>>> = {
  session: { scope: "session", workspaceId: "w" },
  user: { scope: "user" },
  workspace: { scope: "workspace", workspaceId: "w" },
  agent: { scope: "agent", agentId: "a" },
};
async function seeded(place: Partial<MemoryRecord>): Promise<InMemoryMemoryStore> {
  const store = new InMemoryMemoryStore();
  for (const session of ["s1", "s2", "s3"]) {
    for (const [ownerId, word] of OWNERS) {
      if (place.scope === "user" && !ownerId) continue; // refused by the store
      const put = (kind: NonNullable<MemoryRecord["kind"]>, content: string, tags: string[]) =>
        store.put({
          ...place,
          scope: place.scope!,
          ...(ownerId !== undefined ? { ownerId } : {}),
          sessionId: `${session}-${word}`,
          kind,
          content,
          tags,
          importance: 0.6,
        });
      await put("episodic", `${word} the api deploy in ${session} went west after review`, [
        "deploy",
        "api",
      ]);
      await put(
        "procedural",
        `${word} always run the lint step before release, seen in ${session}`,
        ["lint", "release"],
      );
      await put("preference", `${word} I prefer short answers in ${session}`, ["style"]);
      await put("semantic", `Deploy region: ${word}`, ["region"]);
      await put("semantic", "The team ships on Tuesdays", ["team"]);
    }
  }
  return store;
}
const ownerOf = (record: MemoryRecord): string | undefined => ownField(record, "ownerId");
describe("a dream over the memories of several people", () => {
  it.each(Object.keys(PLACES))("keeps them apart in the scope %s", async (name) => {
    const place = PLACES[name]!;
    const store = await seeded(place);
    const before = new Map(
      (await store.list(undefined, { allTenants: true })).map((record) => [record.id, record]),
    );
    await new DreamingEngine({ store }).runDreamCycle({ minSessions: 2 });
    const after = await store.list(undefined, { allTenants: true });
    const made = after.filter((record) => !before.has(record.id));
    for (const [owner, word] of OWNERS) {
      if (place.scope === "user" && !owner) continue;
      const own = made.filter((record) => ownerOf(record) === owner);
      // The dream had work with the memories of each of them. What it makes from sessions is a memory of the user, and that one must have a name.
      if (place.scope === "session" && owner === "") expect(own).toEqual([]);
      else expect(own.length, `made for ${owner}`).toBeGreaterThan(0);
      for (const record of own) {
        expect(
          WORDS.filter((other) => other !== word && record.content.includes(other)),
          record.content,
        ).toEqual([]);
        const sources = (record.metadata?.["consolidatedFrom"] ?? []) as readonly string[];
        expect(sources.length).toBeGreaterThan(0);
        expect(sources.map((id) => ownerOf(before.get(id)!))).toEqual(sources.map(() => owner));
      }
      // Nobody's memory gives way to the memory of somebody else, and an equal text of another person is no duplicate.
      const live = after.filter((record) => ownerOf(record) === owner);
      expect(
        live.some((record) => record.content === "The team ships on Tuesdays"),
        `equal text of ${owner}`,
      ).toBe(true);
      for (const record of live) {
        const by = record.metadata?.["supersededBy"];
        if (typeof by === "string") expect(ownerOf(after.find(({ id }) => id === by)!)).toBe(owner);
      }
    }
    // Every memory of before still belongs to whom it belonged to.
    for (const record of after)
      if (before.has(record.id)) expect(ownerOf(record)).toBe(ownerOf(before.get(record.id)!));
  });
});
