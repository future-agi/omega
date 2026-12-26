/** The chat's `forget` tool erases the memories the person means and no others. Made-up memories only. */
import { InMemoryMemoryStore } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import { FORGET_MAX_MATCHES } from "./memory-operator.js";
import { createChatMemoryTools } from "./memory-tools.js";
import { forgetCardLines } from "./status-tool-card-summary.js";

const WS = "proj-x";
const AGENT = "omega-chat";

interface Row {
  readonly id: string;
  readonly text: string;
  readonly cannotErase?: string;
}
interface Answer {
  readonly ok: boolean;
  readonly forgotten: number;
  readonly note: string;
  readonly reason?: string;
  readonly more?: number;
  readonly erased?: readonly string[];
  readonly closest?: readonly Row[];
  readonly stillStored?: readonly Row[];
  readonly moreStored?: number;
  readonly proof: readonly { readonly verified: boolean }[];
  readonly failed?: readonly { readonly id: string; readonly reason: string }[];
}

function chat(
  memory: InMemoryMemoryStore,
  user: { userId?: string; getSessionId?: () => string } = {},
) {
  const tools = createChatMemoryTools({ memory, workspaceId: WS, agentId: AGENT, ...user });
  const call = async (name: string, input: object): Promise<unknown> =>
    await tools.find((tool) => tool.name === name)!.execute(input as never, {} as never);
  return {
    correct: async (fact: string, replaces: string) =>
      await call("remember", { fact, replaces: [replaces] }),
    remember: async (...facts: string[]) => {
      for (const fact of facts) await call("remember", { fact });
    },
    recall: async (query: string) =>
      (await call("recall", { query })) as { ids?: string[]; memories: string[] },
    forget: async (input: { query?: string; ids?: readonly string[] }) =>
      (await call("forget", input)) as Answer,
  };
}

async function texts(memory: InMemoryMemoryStore): Promise<string[]> {
  return (await memory.list()).map((record) => record.content).sort();
}

async function idOf(memory: InMemoryMemoryStore, text: string): Promise<string> {
  return (await memory.list()).find((record) => record.content === text)!.id;
}

const BOAT = "The user's boat is called Swift.";
const TRAILER = "The user's boat trailer is in Kiel.";
const HARBOUR = "The user's boat is moored in the north harbour.";
const LUNCH = "The user has lunch at noon.";

/** Asks for a memory in some words, which erases nothing, and then names the one with `text` by the id it was given. */
async function askThenErase(
  person: ReturnType<typeof chat>,
  query: string,
  text: string,
): Promise<Answer> {
  const asked = await person.forget({ query });
  expect(asked, query).toMatchObject({ ok: false, forgotten: 0, reason: "which_memory" });
  const row = asked.closest!.find((item) => item.text === text);
  expect(row, `${text} is offered for: ${query}`).toBeDefined();
  return await person.forget({ ids: [row!.id] });
}

describe("forget with a query", () => {
  it("erases the one memory whose full text the query is, and names it", async () => {
    const memory = new InMemoryMemoryStore(),
      dana = chat(memory);
    await dana.remember(BOAT, TRAILER, HARBOUR, LUNCH);
    const out = await dana.forget({ query: " the user's boat trailer  is in Kiel" });
    expect(out).toMatchObject({
      ok: true,
      forgotten: 1,
      erased: [TRAILER],
      note: "erased + verified absent",
      proof: [{ verified: true }],
    });
    expect(await texts(memory)).toEqual([BOAT, HARBOUR, LUNCH].sort());
  });

  it.each([
    ["a word is missing in the request", "Dana's boat is in Oslo", "Dana's boat cover is in Oslo."],
    ["another person", "Omar plays the cello", "Omar's brother plays the cello."],
    ["another time", "the bakery opens at six", "The old bakery opens at six."],
    ["the opposite", "Noor is allergic to eggs", "Noor is not allergic to eggs."],
    ["the opposite in German", "Der Nutzer isst Fisch", "Der Nutzer isst keinen Fisch."],
    ["the opposite in Hindi", "मुझे चाय पसंद है", "मुझे चाय पसंद नहीं है।"],
    ["the opposite in Arabic", "المستخدم يشرب الشاي", "المستخدم لا يشرب الشاي."],
    ["the opposite in Chinese", "喜欢喝茶", "用户不喜欢喝茶。"],
    ["the opposite in Japanese", "ユーザーは犬が好き", "ユーザーは犬が好きではない。"],
    ["a date inside another one", "2月8日的会议在南京", "12月8日的会议在南京。"],
    ["a place inside another one", "山口に行きたい", "小山口に行きたい。"],
    ["a plus and a hash", "the favourite language is F#", "The favourite language is F++."],
    ["no sign", "the favourite language is F", "The favourite language is F#."],
    ["plus and minus", "the blood type is B+", "The blood type is B-."],
    ["a minus sign", "the freezer is at 7 degrees", "The freezer is at -7 degrees."],
    ["a currency", "the budget is €300", "The budget is $300."],
    ["a decimal point", "the app runs version 21", "The app runs version 2.1."],
    ["a picture", "the mascot is 🐼", "The mascot is 🐨."],
    ["a unit that differs in its case", "the generator gives 5 mW", "The generator gives 5 MW."],
    ["a question", "The team moves to Oslo?", "The team moves to Oslo."],
  ])(
    "erases nothing when the one stored memory says something else: %s",
    async (_difference, query, stored) => {
      const memory = new InMemoryMemoryStore(),
        dana = chat(memory);
      await dana.remember(stored);
      const out = await dana.forget({ query });
      expect(out).toMatchObject({ ok: false, forgotten: 0, proof: [], reason: "which_memory" });
      expect(out.closest!.map((row) => row.text)).toEqual([stored]);
      expect(await texts(memory)).toEqual([stored]);
    },
  );

  it.each(["boat", "the boat", "what the user said about the boat and the harbour of Kiel"])(
    "erases nothing and offers the closest memories with their ids when several could be meant: %s",
    async (query) => {
      const memory = new InMemoryMemoryStore(),
        dana = chat(memory);
      await dana.remember(BOAT, TRAILER, HARBOUR, LUNCH);
      const out = await dana.forget({ query });
      expect(out).toMatchObject({ ok: false, forgotten: 0, proof: [], reason: "which_memory" });
      expect(out.closest!.map((row) => row.text)).toEqual(
        expect.arrayContaining([BOAT, TRAILER, HARBOUR]),
      );
      expect(out.note).toContain("NOTHING was erased");
      expect(await texts(memory), "every memory is still stored").toEqual(
        [BOAT, TRAILER, HARBOUR, LUNCH].sort(),
      );
    },
  );

  it("asks back for one word alone, also when only one memory holds it", async () => {
    const memory = new InMemoryMemoryStore(),
      dana = chat(memory);
    await dana.remember("The user's swim class is on Friday at the Kiel pool.", LUNCH);
    expect(await dana.forget({ query: "Kiel" })).toMatchObject({
      ok: false,
      forgotten: 0,
      reason: "which_memory",
    });
    expect(await texts(memory)).toHaveLength(2);
  });

  it("does not take a near duplicate for the one that is meant", async () => {
    const memory = new InMemoryMemoryStore(),
      dana = chat(memory);
    await dana.remember("Plan A budget is 40000 euros.", "Plan C budget is 90000 euros.");
    expect(await dana.forget({ query: "plan B budget" })).toMatchObject({
      ok: false,
      forgotten: 0,
    });
    expect(await dana.forget({ query: "train to Bern" })).toMatchObject({ forgotten: 0 });
    expect(await texts(memory)).toHaveLength(2);
    expect(
      await askThenErase(dana, "plan C budget", "Plan C budget is 90000 euros."),
    ).toMatchObject({
      forgotten: 1,
      erased: ["Plan C budget is 90000 euros."],
    });
  });

  it("asks back when the only memory with the words of the request says mostly something else", async () => {
    const memory = new InMemoryMemoryStore(),
      dana = chat(memory);
    await dana.remember(
      "The user's car insurance agent is Olga Brandt.",
      "The user's green Skoda is covered by Globex until June.",
    );
    const out = await dana.forget({ query: "car insurance" });
    expect(out).toMatchObject({ ok: false, forgotten: 0, reason: "which_memory" });
    expect(out.closest!.map((row) => row.text)).toContain(
      "The user's car insurance agent is Olga Brandt.",
    );
    expect(await texts(memory)).toHaveLength(2);
  });

  it("erases nothing for a request that describes nothing stored, or that names nothing", async () => {
    const memory = new InMemoryMemoryStore(),
      dana = chat(memory);
    await dana.remember(BOAT, LUNCH);
    for (const query of ["my violin lessons", "our", "is", "zzz"])
      expect((await dana.forget({ query })).forgotten, query).toBe(0);
    expect(await texts(memory)).toHaveLength(2);
    expect(await chat(new InMemoryMemoryStore()).forget({ query: "violin" })).toEqual({
      ok: true,
      forgotten: 0,
      proof: [],
      note: "nothing matched",
    });
  });

  it.each([
    ["Chinese", "用户的猫叫小白。", "用户的狗叫大黑。", "猫叫小白", "用户的"],
    [
      "Hindi",
      "उपयोगकर्ता की बिल्ली का नाम मोती है।",
      "उपयोगकर्ता के कुत्ते का नाम शेरू है।",
      "बिल्ली का नाम मोती",
      "नाम",
    ],
    ["Arabic", "قطة المستخدم اسمها لولو.", "كلب المستخدم اسمه ركس.", "قطة اسمها لولو", "المستخدم"],
    [
      "German",
      "Die Katze des Nutzers heißt Möhre.",
      "Der Hund des Nutzers heißt Bär.",
      "die Katze heißt Möhre",
      "Nutzers",
    ],
  ])(
    "reads %s: the words find the memory, its full text erases it, a word that both hold offers both",
    async (_language, cat, dog, clear, both) => {
      const memory = new InMemoryMemoryStore(),
        dana = chat(memory);
      await dana.remember(cat, dog);
      const asked = await dana.forget({ query: both });
      expect(asked).toMatchObject({ ok: false, forgotten: 0, reason: "which_memory" });
      expect(asked.closest!.map((row) => row.text).sort()).toEqual([cat, dog].sort());
      expect((await dana.forget({ query: clear })).closest![0]!.text).toBe(cat);
      expect(await dana.forget({ query: cat })).toMatchObject({
        ok: true,
        forgotten: 1,
        erased: [cat],
      });
      expect(await texts(memory)).toEqual([dog]);
    },
  );

  it("offers every match when more match than the typed command erases at once, and says how many more there are", async () => {
    const memory = new InMemoryMemoryStore(),
      dana = chat(memory);
    await dana.remember(
      ...Array.from(
        { length: 23 },
        (_, i) => `Shelf number ${i + 1} holds paint from year ${1900 + i}.`,
      ),
    );
    const out = await dana.forget({ query: "shelf paint" });
    expect(out.closest!.length).toBeGreaterThan(FORGET_MAX_MATCHES);
    expect(out.closest!.length + out.more!).toBe(23);
    expect(out.note).toContain(`${out.more} more match`);
    expect(await texts(memory)).toHaveLength(23);
  });

  it("offers the ones that hold every word first, and stops before the texts fill the context", async () => {
    const memory = new InMemoryMemoryStore(),
      dana = chat(memory);
    const long = Array.from({ length: 8 }, (_, i) =>
      `Shelf ${i + 1} holds paint. ${"It was sorted in spring. ".repeat(150)}`.trim(),
    );
    await dana.remember("Shelf 40 holds blue paint and glue.", ...long);
    const out = await dana.forget({ query: "shelf paint blue glue" });
    expect(out.closest![0]!.text).toBe("Shelf 40 holds blue paint and glue.");
    expect(out.closest!.map((row) => row.text).join("").length).toBeLessThanOrEqual(20_000);
    expect(out.closest!.length + out.more!).toBe(9);
    const near = await dana.forget({ query: "shelf velvet copper lantern" });
    expect(near.closest!.length).toBeGreaterThan(0);
    expect(near.closest!.map((row) => row.text).join("").length).toBeLessThanOrEqual(20_000);
  });
});

describe("forget with ids", () => {
  it("erases exactly the ids it offered, several at once", async () => {
    const memory = new InMemoryMemoryStore(),
      dana = chat(memory);
    await dana.remember(BOAT, TRAILER, HARBOUR, LUNCH);
    const { closest } = await dana.forget({ query: "everything about my boat" });
    const ids = closest!.filter((row) => row.text.includes("boat")).map((row) => row.id);
    const out = await dana.forget({ ids });
    expect(out).toMatchObject({ ok: true, forgotten: 3 });
    expect([...out.erased!].sort()).toEqual([BOAT, TRAILER, HARBOUR].sort());
    expect(await texts(memory)).toEqual([LUNCH]);
  });

  it("takes the ids that recall returned", async () => {
    const memory = new InMemoryMemoryStore(),
      dana = chat(memory);
    await dana.remember(BOAT, TRAILER);
    const found = await dana.recall("boat trailer");
    expect(
      await dana.forget({ ids: [found.ids![found.memories.indexOf(TRAILER)]!] }),
    ).toMatchObject({ ok: true, erased: [TRAILER] });
    expect(await texts(memory)).toEqual([BOAT]);
  });

  it("refuses an id this chat has not shown, and an id only another session of the process has shown", async () => {
    const memory = new InMemoryMemoryStore();
    let session = "one";
    const dana = chat(memory, { getSessionId: () => session });
    await dana.remember(BOAT);
    const id = await idOf(memory, BOAT);
    const refused = await dana.forget({ ids: [id] });
    expect(refused).toMatchObject({ ok: false, forgotten: 0, erased: [], failed: [{ id }] });
    expect(refused.failed![0]!.reason).toContain("was not shown in this chat");
    expect(refused.note).toContain("STILL STORED");
    await dana.forget({ query: "boat" });
    session = "two";
    expect(await dana.forget({ ids: [id] })).toMatchObject({ ok: false, forgotten: 0 });
    session = "one";
    expect(await dana.forget({ ids: [id] })).toMatchObject({ ok: true, erased: [BOAT] });
  });

  it("refuses a memory whose text has changed since, and says when it is already gone", async () => {
    const memory = new InMemoryMemoryStore(),
      dana = chat(memory);
    await dana.remember(BOAT, TRAILER, LUNCH);
    await dana.forget({ query: "boat" });
    const boat = await idOf(memory, BOAT),
      trailer = await idOf(memory, TRAILER);
    await memory.delete(trailer);
    const now = (await memory.list()).map((record) =>
      record.id === boat ? { ...record, content: "The user's boat is called Heron." } : record,
    );
    vi.spyOn(memory, "list").mockResolvedValueOnce(now);
    const out = await dana.forget({ ids: [boat, trailer] });
    expect(out).toMatchObject({ ok: false, forgotten: 0 });
    expect(out.failed!.map((item) => item.reason)).toEqual([
      expect.stringContaining("text has changed"),
      expect.stringContaining("no longer stored"),
    ]);
    expect(await texts(memory), "the changed memory was not erased").toHaveLength(2);
  });

  it("does not claim a memory that another chat erased in the same moment", async () => {
    const memory = new InMemoryMemoryStore(),
      dana = chat(memory);
    await dana.remember(BOAT);
    const id = await idOf(memory, BOAT),
      list = memory.list.bind(memory);
    await dana.forget({ query: "boat" });
    vi.spyOn(memory, "list").mockImplementationOnce(async () => {
      const seen = await list();
      await memory.delete(id);
      return seen;
    });
    const out = await dana.forget({ ids: [id] });
    expect(out).toMatchObject({ ok: false, forgotten: 0, erased: [] });
    expect(out.failed![0]!.reason).toContain("no longer stored");
    expect(out.note).not.toContain("STILL STORED");
  });

  it("says that it is gone when another chat erased it while this one was deleting, and that it is stored when the store refused", async () => {
    const memory = new InMemoryMemoryStore(),
      dana = chat(memory);
    await dana.remember(BOAT);
    const id = await idOf(memory, BOAT),
      remove = memory.delete.bind(memory);
    await dana.forget({ query: "boat" });
    const refuses = vi.spyOn(memory, "delete").mockResolvedValue(false);
    const kept = await dana.forget({ ids: [id] });
    expect(kept.failed![0]!.reason).toContain("did not delete");
    expect(kept.note).toContain("STILL STORED");
    refuses.mockImplementation(async (gone) => {
      await remove(gone);
      return false;
    });
    const late = await dana.forget({ ids: [id] });
    expect(late).toMatchObject({ ok: false, forgotten: 0, erased: [] });
    expect(late.failed![0]!.reason).toContain("no longer stored");
    expect(late.note).not.toContain("STILL STORED");
  }, 30_000);

  it("refuses ids that are no list of texts", async () => {
    await expect(chat(new InMemoryMemoryStore()).forget({ ids: "all" as never })).rejects.toThrow(
      "ids must be a list",
    );
    await expect(chat(new InMemoryMemoryStore()).forget({ ids: [] })).rejects.toThrow("query");
  });
});

describe("forget on a store that several people share", () => {
  it("never erases or offers the memory of another person", async () => {
    const memory = new InMemoryMemoryStore(),
      dana = chat(memory, { userId: "dana" }),
      lee = chat(memory, { userId: "lee" });
    await dana.remember("The user's locker is number 14.");
    await lee.remember("The user's locker is number 31.");
    const leeId = await idOf(memory, "The user's locker is number 31.");
    expect(JSON.stringify(await dana.forget({ query: "locker" }))).not.toContain("number 31");
    expect((await dana.forget({ ids: [leeId] })).forgotten).toBe(0);
    expect(
      await askThenErase(dana, "locker is number 14", "The user's locker is number 14."),
    ).toMatchObject({
      ok: true,
      forgotten: 1,
    });
    expect(await texts(memory)).toEqual(["The user's locker is number 31."]);
  });

  it("asks back when the person and the project hold the same memory, and erases the one that is chosen", async () => {
    const memory = new InMemoryMemoryStore(),
      project = chat(memory),
      dana = chat(memory, { userId: "dana" });
    await project.remember("Lunch is at the green cafe.");
    await dana.remember("Lunch is at the green cafe.");
    const out = await dana.forget({ query: "Lunch is at the green cafe." });
    expect(out).toMatchObject({ ok: false, forgotten: 0, reason: "which_memory" });
    const own = (await memory.list("user"))[0]!;
    const chosen = await dana.forget({ ids: [own.id] });
    expect(chosen).toMatchObject({ ok: true, forgotten: 1 });
    expect(
      chosen.stillStored!.map((row) => row.text),
      "the project's copy is named as still stored",
    ).toEqual(["Lunch is at the green cafe."]);
    expect(chosen.note).toContain("STILL STORED");
    expect((await memory.list()).map((record) => record.scope)).toEqual(["workspace"]);
  });

  it("offers a memory the whole organisation shares as one it cannot erase, also beside an own one that is close", async () => {
    const memory = new InMemoryMemoryStore(),
      dana = chat(memory);
    const own = "The canteen closes at three on Fridays.";
    await dana.remember(own);
    const shared = await memory.put({
      scope: "workspace",
      workspaceId: WS,
      agentId: AGENT,
      orgId: "acme",
      content: "The canteen closes at three.",
      tags: ["user-fact"],
      importance: 0.9,
    } as never);
    for (const query of ["canteen closes at three", "The canteen closes at three."]) {
      const out = await dana.forget({ query });
      expect(out).toMatchObject({ ok: false, forgotten: 0, reason: "which_memory" });
      const row = out.closest!.find((item) => item.id === shared.id);
      expect(row!.cannotErase).toContain("organisation shares it");
      expect(out.closest!.find((item) => item.text === own)!.cannotErase).toBeUndefined();
    }
    const refused = await dana.forget({ ids: [shared.id] });
    expect(refused).toMatchObject({ ok: false, forgotten: 0 });
    expect(refused.failed![0]!.reason).toContain("organisation shares it");
    expect(await texts(memory)).toEqual(["The canteen closes at three.", own].sort());
  });
});

describe("what forget leaves is named", () => {
  it("names the notes that repeat an erased memory, and erases them by their ids", async () => {
    const memory = new InMemoryMemoryStore(),
      dana = chat(memory);
    await dana.remember(BOAT, LUNCH);
    const note = "Task [completed]: Remember that the user's boat is called Swift.";
    await memory.put({
      scope: "workspace",
      workspaceId: WS,
      agentId: AGENT,
      content: note,
      tags: ["episode"],
      importance: 0.4,
    });
    const out = await dana.forget({ query: BOAT });
    expect(out).toMatchObject({ ok: true, erased: [BOAT] });
    expect(out.stillStored!.map((row) => row.text)).toEqual([note]);
    expect(await dana.forget({ ids: out.stillStored!.map((row) => row.id) })).toMatchObject({
      ok: true,
      erased: [note],
    });
    expect(await texts(memory)).toEqual([LUNCH]);
  });

  it("says how many more notes repeat it than it names, and names those after the first are gone", async () => {
    const memory = new InMemoryMemoryStore(),
      dana = chat(memory);
    await dana.remember(BOAT);
    for (let at = 1; at <= 12; at += 1)
      await memory.put({
        ...{ scope: "workspace", workspaceId: WS, agentId: AGENT, tags: ["episode"] },
        content: `Task ${at}: Remember that the user's boat is called Swift.`,
        importance: 0.4,
      });
    const out = await dana.forget({ query: BOAT });
    expect(out.stillStored).toHaveLength(10);
    expect(out.moreStored).toBe(2);
    expect(out.note).toContain(" 2 more are stored and not listed");
    expect(forgetCardLines(out as never).at(-1)).toBe(
      "still stored: 10 and 2 more memories say the same",
    );
    const ids = (row: Answer): string[] => row.stillStored!.map(({ id }) => id);
    const named = await dana.forget({ ids: ids(out) });
    expect(named.stillStored).toHaveLength(2);
    expect(named.moreStored).toBeUndefined();
    await dana.forget({ ids: ids(named) });
    expect(await texts(memory)).toEqual([]);
  });

  it("names a note that says an erased Hindi memory in another order, and not one about something else", async () => {
    const memory = new InMemoryMemoryStore(),
      dana = chat(memory),
      cow = "मेरी गाय का नाम गौरी है।";
    await dana.remember(cow);
    const note = "गौरी है मेरी गाय का नाम, यह याद रखें";
    for (const content of [note, "मेरी नाव का नाम लहर है"])
      await memory.put({
        scope: "workspace",
        workspaceId: WS,
        agentId: AGENT,
        content,
        tags: ["episode"],
        importance: 0.4,
      });
    const out = await dana.forget({ query: cow });
    expect(out.stillStored!.map((row) => row.text)).toEqual([note]);
  });

  it("names the older version that a corrected memory replaced", async () => {
    const memory = new InMemoryMemoryStore(),
      dana = chat(memory);
    await dana.remember(BOAT);
    await dana.correct("The user's boat is called Heron.", await idOf(memory, BOAT));
    const out = await dana.forget({ query: "The user's boat is called Heron." });
    expect(out).toMatchObject({ ok: true, erased: ["The user's boat is called Heron."] });
    expect(out.stillStored!.map((row) => row.text)).toEqual([BOAT]);
  });

  it("keeps the erased text out of the audit of the store", async () => {
    const memory = new InMemoryMemoryStore(),
      dana = chat(memory);
    await dana.remember(TRAILER);
    await dana.forget({ query: "boat" });
    await dana.forget({ ids: [await idOf(memory, TRAILER)] });
    expect(JSON.stringify(await memory.listOperations())).not.toContain("Kiel");
  });
});
