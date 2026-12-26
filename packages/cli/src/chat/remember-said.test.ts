import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ToolExecutionContext,
} from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { createChatMemoryTools, RECALL_CORRECTION_NOTE } from "./memory-tools.js";
import { forgetAmongRules, keepIfRule, savedFactLine, withRulesLeft } from "./remember-said.js";
import { chatRules, MOST_RULES, saveRule } from "./rules.js";
import { type Said, sortedFrom, sorterFor } from "./sort-said.js";
import { rememberedLine } from "./told-to-remember.js";

const made: string[] = [];
afterEach(() => {
  for (const folder of made.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function person() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-said-")));
  made.push(root);
  mkdirSync(path.join(root, "app"));
  return chatRules(
    { HOME: root, OMEGA_HOME: path.join(root, ".omega") } as NodeJS.ProcessEnv,
    path.join(root, "app"),
    undefined,
  );
}

/** A model that answers with this text, and what it was asked. */
function model(answer: string | (() => Promise<string>)) {
  const asked: ModelRequest[] = [];
  const provider = {
    id: "stand-in",
    generate: async (request: ModelRequest) => {
      asked.push(request);
      return { content: typeof answer === "string" ? answer : await answer() };
    },
  } as unknown as ModelProvider;
  return {
    asked,
    sort: (waitsMs?: number) => sorterFor(() => ({ provider, model: "m" }), waitsMs),
  };
}

const says = (kind: Said) => async (texts: readonly string[]) => texts.map(() => kind);

describe("sorting what was said into facts and rules", () => {
  it("asks the chat's model once, with the texts as data and without tools", async () => {
    const { asked, sort } = model('["every-chat","fact"]');
    expect(await sort()(["always answer in German", "my dog is called Bello"])).toEqual([
      "every-chat",
      "fact",
    ]);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.tools).toEqual([]);
    expect(asked[0]!.messages.at(-1)!.content).toBe(
      '["always answer in German","my dog is called Bello"]',
    );
  });

  it.each([
    "",
    "every-chat",
    '["every-chat"]',
    '["every-chat","yes"]',
    '["fact","fact","fact"]',
    "[broken",
    '{"0":"fact"}',
  ])("knows nothing from an unclear answer: %s", (answer) => {
    expect(sortedFrom(answer, 2)).toBeUndefined();
  });

  it("reads a list that stands in a sentence or a code block", () => {
    expect(sortedFrom('Here it is:\n```json\n["fact"]\n```', 1)).toEqual(["fact"]);
  });

  it("knows nothing without a model, when the model fails, and when it does not answer in time", async () => {
    expect(await sorterFor(() => undefined)(["always German"])).toBeUndefined();
    const fails = model(() => Promise.reject(new Error("429")));
    expect(await fails.sort()(["always German"])).toBeUndefined();
    const streamsOnly = {
      id: "stand-in",
      generate: () => Promise.reject(new Error("only streamed requests")),
      stream: async function* () {
        yield { kind: "model.stream.delta", content: '["every-' };
        yield { kind: "model.stream.delta", content: 'chat"]' };
      },
    } as unknown as ModelProvider;
    expect(
      await sorterFor(() => ({ provider: streamsOnly, model: "m" }))(["always German"]),
    ).toEqual(["every-chat"]);
    const { asked, sort } = model('["fact"]');
    expect(await sort()([])).toBeUndefined();
    expect(asked).toEqual([]);
  });
});

describe("/remember", () => {
  it("keeps a rule for every chat, and says so", async () => {
    const rules = person();
    const kept = await keepIfRule(rules, says("every-chat"), "always answer me in German");
    expect(kept).toEqual({
      ok: true,
      content: "always answer me in German",
      line: "✓ Rule for every chat: always answer me in German.\n/memory shows your rules and takes one away.",
    });
    expect((await rules.here()).map(({ words }) => words)).toEqual(["always answer me in German"]);
    expect(rememberedLine(kept!)).toBe(kept!.line);
  });

  it("leaves a fact to the memory of the project, also when no model can say what it is", async () => {
    const rules = person();
    expect(await keepIfRule(rules, says("fact"), "my dog is called Bello")).toBeUndefined();
    // Too long for a rule: it stays what could always be saved, a fact.
    const long = `${"The handbook of the shop says a lot. ".repeat(80)}Always answer me in German.`;
    expect(await keepIfRule(rules, says("every-chat"), long)).toBeUndefined();
    expect(
      await keepIfRule(rules, async () => undefined, "always answer me in German"),
    ).toBeUndefined();
    expect(await rules.here()).toEqual([]);
    expect(savedFactLine("my dog is called Bello")).toBe(
      "✓ Saved for this project: my dog is called Bello. The chats of this project use it; /forget removes it.",
    );
  });

  it("does not keep a wish to be asked less, and says where that is set", async () => {
    const rules = person();
    expect(await keepIfRule(rules, says("asks-less"), "never ask me again")).toMatchObject({
      ok: false,
      line: expect.stringContaining("/permissions") as string,
    });
    expect(await rules.here()).toEqual([]);
  });

  it("names the rules when there are too many, and keeps them all", async () => {
    const rules = person();
    for (let nth = 0; nth < MOST_RULES; nth += 1)
      await saveRule(rules.place, { words: `rule ${nth}`, everyChat: true });
    const kept = await keepIfRule(rules, says("every-chat"), "one more");
    expect(kept?.ok).toBe(false);
    expect(kept?.line).toMatch(
      /Take one away in \/memory first:\n  \[1\] rule 0\n  \[2\] rule 1\n/u,
    );
    expect(await rules.here()).toHaveLength(MOST_RULES);
  });
});

describe("/forget and rules", () => {
  it("names the rules that match and leaves them; only their name takes one away", async () => {
    const rules = person();
    await saveRule(rules.place, { words: "always answer me in German", everyChat: true });
    const [german] = await rules.here();
    expect(await forgetAmongRules(rules, "French")).toBeUndefined();
    expect(await forgetAmongRules(rules, "Ger")).toBeUndefined();
    const left = await forgetAmongRules(rules, "german answer");
    expect(left).toMatchObject({
      isDone: false,
      line: expect.stringContaining(`[${german!.name}] always answer me in German`) as string,
    });
    expect(await rules.here()).toHaveLength(1);
    expect(await forgetAmongRules(rules, "rule 77")).toMatchObject({
      isDone: true,
      line: "No rule here is called 77. /memory shows them.",
    });
    expect(await forgetAmongRules(rules, `rule ${german!.name}`)).toEqual({
      isDone: true,
      line: "✓ No longer a rule: always answer me in German\nOmega forgot it. To keep it as a fact of this project: /remember always answer me in German",
    });
    expect(await rules.here()).toEqual([]);
  });

  it("the model is told that a rule still holds, and cannot take it away", async () => {
    const rules = person();
    await saveRule(rules.place, {
      words: "never change a file in the folder prod",
      everyChat: true,
    });
    const answer = { ok: true, forgotten: 0 };
    expect(await withRulesLeft(rules, "folder prod", answer)).toMatchObject({
      ...answer,
      rulesLeft: ["never change a file in the folder prod"],
    });
    expect(await withRulesLeft(rules, "dog", answer)).toBe(answer);
    expect(await withRulesLeft(undefined, "folder prod", answer)).toBe(answer);
    expect(await rules.here()).toHaveLength(1);
  });
});

describe("correcting a saved fact", () => {
  it("recall gives an id only for what remember can replace, so the correction goes through", async () => {
    const memory = new InMemoryMemoryStore();
    const binding = { workspaceId: "app", agentId: "chat" };
    const [remember, recall] = createChatMemoryTools({
      memory,
      ...binding,
      getSessionId: () => "s1",
    });
    const run = async (tool: typeof remember, args: JsonObject): Promise<JsonObject> =>
      (await tool!.execute(args, {} as ToolExecutionContext)) as JsonObject;
    await run(remember, { fact: "The user lives in Ghent." });
    // What Omega said in an earlier chat, kept as a turn.
    await memory.put({
      scope: "session",
      sessionId: "s1",
      ...binding,
      content: "You live in Ghent.",
      tags: ["conversation"],
      importance: 0.5,
    });
    const found = await run(recall, { query: "Ghent" });
    const [memories, ids] = [found["memories"] as string[], found["ids"] as string[]];
    expect(memories).toEqual(
      expect.arrayContaining(["The user lives in Ghent.", "You live in Ghent."]),
    );
    expect(ids[memories.indexOf("You live in Ghent.")]).toBe("");
    expect(found["correction"]).toBe(RECALL_CORRECTION_NOTE);
    const usable = ids.filter((id) => id !== "");
    expect(usable).toHaveLength(1);
    expect(
      await run(remember, { fact: "The user lives in Bruges.", replaces: usable }),
    ).toMatchObject({ ok: true, replaced: usable });
    // An id of something else is refused as before.
    expect(await run(remember, { fact: "x", replaces: ["not-one-of-mine"] })).toMatchObject({
      ok: false,
    });
  });
});
