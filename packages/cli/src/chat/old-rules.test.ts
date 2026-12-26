import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { rememberVerifiedUserFact, userFactContents } from "./memory-operator.js";
import { findOldRules, makeRulesOf } from "./old-rules.js";
import { followedLine } from "./remember-said.js";
import { chatRules, MOST_RULES, saveRule } from "./rules.js";
import type { Said } from "./sort-said.js";

const made: string[] = [];
afterEach(() => {
  for (const folder of made.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const GERMAN = "The user wants every answer in German.";
const PROD = "Never change files in the folder prod.";
const DOG = "The user's dog is called Bello.";

/** A project with facts of an earlier version, and a model that knows which of them are rules. */
async function project() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-old-rules-")));
  made.push(root);
  mkdirSync(path.join(root, "app"));
  const rules = chatRules(
    { HOME: root, OMEGA_HOME: path.join(root, ".omega") } as NodeJS.ProcessEnv,
    path.join(root, "app"),
    undefined,
  );
  const memory = new InMemoryMemoryStore();
  const scope = { projectId: "app", sessionId: "s", agentId: "chat" };
  for (const fact of [GERMAN, DOG, PROD])
    await rememberVerifiedUserFact(memory, fact, scope, "slash-remember");
  await memory.put({
    scope: "workspace",
    workspaceId: "app",
    agentId: "chat",
    content: "always from a turn",
    tags: ["conversation"],
    importance: 0.5,
  });
  const asked: (readonly string[])[] = [];
  const kinds: Record<string, Said> = {
    [GERMAN]: "every-chat",
    [PROD]: "this-project",
    [DOG]: "fact",
  };
  const sort = async (texts: readonly string[]) => (
    asked.push(texts), texts.map((text) => kinds[text] ?? "fact")
  );
  const facts = async (): Promise<string[]> => userFactContents(await memory.list());
  return { rules, memory, scope, sort, asked, facts };
}

describe("facts from before there were rules", () => {
  it("finds the rules among them, once, and changes nothing by looking", async () => {
    const { rules, memory, scope, sort, asked, facts } = await project();
    const found = await findOldRules(memory, scope, rules, sort);
    expect([...found!].sort((one, other) => one.words.localeCompare(other.words))).toEqual([
      { words: PROD, everyChat: false },
      { words: GERMAN, everyChat: true },
    ]);
    expect(await findOldRules(memory, scope, rules, sort)).toEqual([]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).not.toContain("always from a turn");
    expect(await facts()).toHaveLength(3);
    expect(await rules.here()).toEqual([]);
  });

  it("asks again later when no model could say, and asks no model in a project without facts", async () => {
    const { rules, memory, scope, sort } = await project();
    expect(await findOldRules(memory, scope, rules, async () => undefined)).toBeUndefined();
    expect(await findOldRules(memory, scope, rules, sort)).toHaveLength(2);
    const never = () => Promise.reject(new Error("no model is asked"));
    expect(
      await findOldRules(
        new InMemoryMemoryStore(),
        { ...scope, projectId: "empty" },
        chatRules(rules.place.env, path.dirname(rules.place.workspaceRoot), undefined),
        never,
      ),
    ).toEqual([]);
  });

  it("a yes makes rules of them, and they are no facts any more", async () => {
    const { rules, memory, scope, sort, facts } = await project();
    const done = await makeRulesOf(
      memory,
      scope,
      rules,
      (await findOldRules(memory, scope, rules, sort))!,
    );
    expect(done.stayed).toEqual([]);
    expect((await rules.here()).map(({ words }) => words).sort()).toEqual([PROD, GERMAN].sort());
    expect(await facts()).toEqual([DOG]);
    expect(followedLine({ now: [GERMAN], stayed: [] })).toBe(
      `✓ Followed in every message from now on: ${GERMAN}\n/memory shows your rules and takes one away.`,
    );
  });

  it("what does not fit stays a fact, and the person is told", async () => {
    const { rules, memory, scope, facts } = await project();
    for (let nth = 1; nth < MOST_RULES; nth += 1)
      await saveRule(rules.place, { words: `rule ${nth}`, everyChat: true });
    const done = await makeRulesOf(memory, scope, rules, [
      { words: GERMAN, everyChat: true },
      { words: PROD, everyChat: true },
    ]);
    expect(done).toMatchObject({ now: [GERMAN], stayed: [PROD] });
    expect(await facts()).toEqual(expect.arrayContaining([DOG, PROD]));
    expect(followedLine(done)).toContain(
      `Not a rule, it stays as it was: ${PROD}\nWhy: at most ${MOST_RULES} rules go along`,
    );
    const long = `never ${"x".repeat(600)}`;
    const other = await makeRulesOf(memory, scope, rules, [{ words: long, everyChat: true }]);
    expect(followedLine(other)).toMatch(/Why: one rule has at most 500 characters\.\n\/memory/u);
  });
});
