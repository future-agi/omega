import { describe, expect, it } from "vitest";
import type { AgentSpec } from "@omega/core";
import { ChatBefore, chatsLeftHere, heldBackLine } from "./chat-before.js";
import { AT_A_PROVIDER, ON_THIS_COMPUTER } from "./places-of-words.js";
import type { ChatSessionSummary } from "./session-controls.js";
import { ChatTurnPrompts } from "./stable-prompt.js";
import { mayGoAlong } from "./words-of-chats.js";

const chat = (
  id: string,
  day: number,
  more: Partial<ChatSessionSummary> = {},
): ChatSessionSummary => ({
  id,
  turns: 2,
  current: false,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: new Date(2026, 11, day, 18, 2).toISOString(),
  firstMessage: "Tell Mia about the blue Skoda",
  title: "Skoda papers",
  ...more,
});
const NOBODY: NodeJS.ProcessEnv = { HOME: "/nowhere", OMEGA_HOME: "/nowhere" };
const listing =
  (...chats: ChatSessionSummary[]) =>
  async () =>
    chats;
/** A model at `to`, and where the saved chats ran: by default on this computer. */
const words = (to: string, ran: Record<string, string | undefined> = {}) => {
  const placeOfChat = (id: string) => (Object.hasOwn(ran, id) ? ran[id] : ON_THIS_COMPUTER);
  return {
    goesTo: () => to,
    placeOfChat,
    admitsChat: (id: string) => mayGoAlong(placeOfChat(id), to),
  };
};

describe("what the model is told about a last chat that is held back from it", () => {
  it("says that there was one, when and on what kind of model, and nothing from it", () => {
    const line = heldBackLine(chat("a", 24), ON_THIS_COMPUTER);
    expect(line).toContain("it ran on 2026-12-24 at 18:02 with a model on this computer.");
    expect(line).toContain("you do not know what was said or done in it");
    expect(line).toContain("`/resume` opens it");
    expect(line).not.toMatch(/Mia|Skoda|\n/u);
    expect(heldBackLine({ createdAt: "no date" }, undefined)).toContain(
      "it ran with another model.",
    );
  });

  it("names no address of a server of the person's own", () => {
    const office = heldBackLine(chat("a", 24), "own:llm.office.example:8080");
    expect(office).toContain("with a model on a server of the person's own.");
    expect(office).not.toContain("office.example");
    for (const place of ["own:127.0.0.1:1234", "own:localhost:1234", "own:[::1]:1234"])
      expect(heldBackLine(chat("a", 24), place)).toContain("with a model on this computer.");
    expect(heldBackLine(chat("a", 24), "own:unknown")).not.toContain("unknown");
  });

  it("is said only when the last chat may not go along", async () => {
    const said = (
      to: string,
      ran: Record<string, string | undefined>,
      ...chats: ChatSessionSummary[]
    ) => new ChatBefore().lineFor("now", true, words(to, ran), NOBODY, listing(...chats));
    expect(await said(AT_A_PROVIDER, {}, chat("a", 3), chat("b", 9))).toContain("2026-12-09");
    expect(
      await said(AT_A_PROVIDER, { b: AT_A_PROVIDER }, chat("a", 3), chat("b", 9)),
    ).toBeUndefined();
    expect(
      await said(ON_THIS_COMPUTER, { b: "own:llm.office.example" }, chat("b", 9)),
    ).toBeUndefined();
    expect(await said("own:one:1", { b: "own:two:1" }, chat("b", 9))).toContain("2026-12-09");
    expect(await said(AT_A_PROVIDER, { b: undefined }, chat("b", 9))).toContain(
      "with another model.",
    );
    expect(
      await said(
        AT_A_PROVIDER,
        {},
        chat("now", 20),
        chat("mine", 19, { current: true }),
        chat("empty", 18, { turns: 0, title: "Named only" }),
      ),
    ).toBeUndefined();
    expect(await said(AT_A_PROVIDER, {})).toBeUndefined();
  });

  it("leaves out a chat that another window has open", () => {
    expect(
      chatsLeftHere([chat("open", 18), chat("left", 17)], new Set(["open"])).map(({ id }) => id),
    ).toEqual(["left"]);
  });

  it("is worked out once for a chat, and anew for the next one or when the model moves", async () => {
    const before = new ChatBefore();
    let looked = 0;
    const list =
      (...chats: ChatSessionSummary[]) =>
      async () => {
        looked += 1;
        return chats;
      };
    const first = await before.lineFor(
      "one",
      true,
      words(AT_A_PROVIDER),
      NOBODY,
      list(chat("a", 3)),
    );
    expect(first).toContain("2026-12-03");
    expect(
      await before.lineFor("one", false, words(AT_A_PROVIDER), NOBODY, list(chat("a", 25))),
    ).toBe(first);
    expect(looked).toBe(1);
    expect(
      await before.lineFor("one", false, words(ON_THIS_COMPUTER), NOBODY, list(chat("a", 25))),
    ).toBeUndefined();
    expect(
      await before.lineFor("one", false, words(AT_A_PROVIDER), NOBODY, list(chat("a", 25))),
    ).toContain("2026-12-25");
    expect(
      await before.lineFor("two", true, words(AT_A_PROVIDER), NOBODY, list(chat("one", 26))),
    ).toContain("2026-12-26");
  });

  it("says nothing in a chat that is opened again, when the list cannot be read, or when it does not come", async () => {
    const at = words(AT_A_PROVIDER);
    const opened = new ChatBefore();
    expect(
      await opened.lineFor("opened", false, at, NOBODY, listing(chat("a", 3))),
    ).toBeUndefined();
    expect(
      await opened.lineFor("opened", false, words("own:x:1"), NOBODY, listing(chat("a", 3))),
    ).toBeUndefined();
    expect(
      await new ChatBefore().lineFor("now", true, at, NOBODY, async () => {
        throw new Error("no disk");
      }),
    ).toBeUndefined();
    expect(
      await new ChatBefore().lineFor("now", true, at, NOBODY, () => new Promise(() => undefined)),
    ).toBeUndefined();
  });
});

describe("where it stands in the prompt", () => {
  const spec = {
    id: "chat",
    name: "Chat",
    model: "m",
    instructions: "You are Omega.\n\n# Operating environment\n- Today's date: 2026-12-26",
  } as AgentSpec;
  const later = { ...spec, instructions: spec.instructions.replace("26", "27") };
  const chatBefore = heldBackLine(chat("a", 24), ON_THIS_COMPUTER);

  it("ends the one system prompt of the chat, also when a setting changes", () => {
    const prompts = new ChatTurnPrompts();
    const first = prompts.next({ spec, chatBefore, keep: true, historyLength: 0 });
    expect(first.spec.instructions).toBe(`${spec.instructions}\n\n${chatBefore}`);
    expect(
      prompts.next({ spec: later, chatBefore, keep: true, historyLength: 2 }).spec.instructions,
    ).toBe(first.spec.instructions);
    // Another chat is opened in the same window.
    expect(prompts.next({ spec, keep: true, historyLength: 4 }).spec.instructions).toBe(
      spec.instructions,
    );
  });

  it("stands before the turn's own text on every other route, and a chat without it is as it was", () => {
    const prompts = new ChatTurnPrompts();
    const next = (more: object) =>
      prompts.next({ spec, keep: false, historyLength: 0, ...more }).spec;
    expect(next({ chatBefore, note: "NOTE" }).instructions).toBe(
      `${spec.instructions}\n\n${chatBefore}\n\nNOTE`,
    );
    expect(next({ note: "NOTE" }).instructions).toBe(`${spec.instructions}\n\nNOTE`);
    expect(next({})).toBe(spec);
  });
});
