import { InMemoryMemoryStore, type MemoryQuery, type MemoryStore } from "@omega/core";
import { describe, expect, it } from "vitest";
import { asksAboutThePerson, FACTS_ABOUT_THE_PERSON } from "./about-the-person.js";
import { CHAT_AGENT_ID } from "./agent-runtime.js";
import { withRankedRecall } from "./ranked-recall.js";

describe("a question about the person", () => {
  it.each([
    "what do you know about me?",
    "What do you remember?",
    "so, what do you still remember about me",
    "who am I?",
    "Tell me everything about me.",
    "what have I told you so far?",
    "Fix it first.\nwho am i",
    "Was weißt du über mich?",
    "Wer bin ich?",
    "¿Qué sabes de mí?",
    "Que sais-tu sur moi ?",
    "O que você sabe sobre mim?",
    "Cosa sai di me?",
    "आप मेरे बारे में क्या जानते हैं?",
    "Что ты знаешь обо мне?",
    "你知道我什么？",
    "私について何を覚えていますか",
    "나에 대해 뭘 알고 있어?",
  ])("is known as one: %s", (text) => expect(asksAboutThePerson(text)).toBe(true));

  it.each([
    "what do you know about metaclasses?",
    "what do you know about our landlord",
    "why does the method return undefined?",
    "tell me about memory leaks",
    "who am I?\nRead src/orders.ts and tell me what it does.",
    "Was weißt du über Michigan?",
    "你知道我们的仓库在哪里吗",
    "您知道我們的倉庫在哪裡嗎",
    "remember that my sister turns 31",
  ])("is not found in: %s", (text) => expect(asksAboutThePerson(text)).toBe(false));
});

describe("what the chat's memory gives for it", () => {
  const save = (store: MemoryStore, content: string, more: object = {}) =>
    store.put({
      ...{ scope: "workspace", workspaceId: "shop", agentId: CHAT_AGENT_ID, content },
      ...{ tags: ["user-fact"], importance: 0.9, ...more },
    } as Parameters<MemoryStore["put"]>[0]);
  const ask = async (store: MemoryStore, text: string, more: Partial<MemoryQuery> = {}) =>
    (
      await withRankedRecall(store).search({
        text,
        scopes: ["workspace", "user"],
        workspaceId: "shop",
        ...more,
      })
    ).map(({ record }) => record.content);

  it("is every saved fact of this project, and nothing that is another person's or another project's", async () => {
    const store = new InMemoryMemoryStore();
    await save(store, "The user's landlord is Mr Okafor.");
    await save(store, "Sister Mira turns 31.");
    await save(store, "A note of the program.", { tags: ["conversation"] });
    await save(store, "Of another project.", { workspaceId: "other" });
    await save(store, "Of Sam.", { scope: "user", ownerId: "sam" });
    await save(store, "Of Kim.", { scope: "user", ownerId: "kim" });
    const both = ["Sister Mira turns 31.", "The user's landlord is Mr Okafor."];
    expect((await ask(store, "What do you know about me?")).sort()).toEqual(both);
    expect((await ask(store, "What do you know about me?", { ownerId: "sam" })).sort()).toEqual(
      ["Of Sam.", ...both].sort(),
    );
    // A search that leaves out the project gets nothing of it.
    expect(await ask(store, "What do you know about me?", { scopes: ["session"] })).toEqual([]);
    // Any other question is searched as before.
    expect(await ask(store, "Which colour has the sky?")).not.toContain("Sister Mira turns 31.");
  });

  it("has what the search finds first, however old and long it is, and then the newest", async () => {
    const store = new InMemoryMemoryStore();
    const wish = `Always answer me in German. ${"This holds for each chat. ".repeat(115)}`.trim();
    await save(store, wish);
    for (let i = 0; i < 60; i += 1) await save(store, `Shelf number ${i} holds maps.`);
    const given = await ask(store, "What do you know about me?");
    expect(given).toHaveLength(FACTS_ABOUT_THE_PERSON);
    expect(given[0]).toBe(wish);
    expect(given).toContain("Shelf number 59 holds maps.");
    expect(given).not.toContain("Shelf number 0 holds maps.");
  });

  it("is not without an end", async () => {
    const store = new InMemoryMemoryStore();
    for (let i = 0; i < 60; i += 1) await save(store, `Fact number ${i}.`);
    expect(await ask(store, "who am i?")).toHaveLength(FACTS_ABOUT_THE_PERSON);
    const long = new InMemoryMemoryStore();
    for (let i = 0; i < 5; i += 1) await save(long, `${i} ${"x".repeat(1_500)}`);
    expect(await ask(long, "who am i?")).toHaveLength(2);
  });
});
