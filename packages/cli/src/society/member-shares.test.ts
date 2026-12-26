import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelProvider, ModelRequest } from "@omega/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runElasticSocietyChatTurn, type ElasticMemberRunnerInput } from "./elastic-turn.js";
import { membersAskedFor, plannedTeamText, shareParts, type PlannedPart } from "./member-shares.js";

const some = (count: number, more: Partial<PlannedPart> = {}, noun = "area"): PlannedPart[] =>
  Array.from({ length: count }, (_, i) => ({ text: `check ${noun} ${i + 1}`, ...more }));
const share = (
  parts: readonly PlannedPart[],
  request = "check the areas",
  workspaceRoot?: string,
) => shareParts(parts, { request, workspaceRoot });

describe("small parts share a member by the size of their work", () => {
  it("gives each part its own member while there are few, whatever their size", () => {
    expect(share(some(1)).map((s) => s.length)).toEqual([1]);
    expect(share(some(8)).map((s) => s.length)).toEqual(Array(8).fill(1));
  });

  it("keeps every part once, in the plan's order", () => {
    const parts = some(60);
    const shares = share(parts);
    expect(shares).toHaveLength(8);
    expect(
      shares
        .flat()
        .map((p) => p.text)
        .sort(),
    ).toEqual(parts.map((p) => p.text).sort());
    for (const s of shares) {
      const at = s.map((p) => parts.indexOf(p));
      expect(at).toEqual([...at].sort((a, b) => a - b));
    }
    expect(
      Math.max(...shares.map((s) => s.length)) - Math.min(...shares.map((s) => s.length)),
    ).toBeLessThanOrEqual(1);
  });

  it("starts sharing sooner when the chat expects a smaller team, and never later", () => {
    const members = (expected: number) => shareParts(some(20), { request: "r", expected }).length;
    expect([1, 4, 8, 20].map(members)).toEqual([1, 4, 8, 8]);
  });

  it("sets no most: more work brings more members", () => {
    expect(share(some(500)).length).toBeGreaterThan(8);
    expect(share(some(5_000)).length).toBeGreaterThan(share(some(500)).length * 8);
  });

  it("gives every large part a member of its own, and every part the request gives one", () => {
    expect(share(some(500, { large: true }))).toHaveLength(500);
    expect(share(some(500, { own: true }))).toHaveLength(500);
    const mixed = share([...some(20, { large: true }, "chapter"), ...some(40)]);
    expect(mixed.filter((s) => s.some((p) => p.large === true)).every((s) => s.length === 1)).toBe(
      true,
    );
    expect(mixed.length).toBe(20 + 2);
  });

  it("never puts parts that need files and parts that do not on one member", () => {
    const shares = share([
      ...some(30, { files: true }, "file"),
      ...some(30, { files: false }, "question"),
    ]);
    expect(shares).toHaveLength(8);
    for (const s of shares) expect(new Set(s.map((p) => p.files)).size).toBe(1);
  });

  it("shares more when the request itself is long, since every member is sent it", () => {
    const parts = Array.from({ length: 200 }, (_, i) => ({
      text: `row ${i} ${"x".repeat(8_000)}`,
    }));
    expect(share(parts, "short")).toHaveLength(57); // 200 parts of about 2,260 tokens, 8,000 a member
    expect(share(parts, parts.map((p) => p.text).join("\n"))).toHaveLength(8);
  });

  it("leaves the first part to its member when it is the primary executor", () => {
    const shares = shareParts(some(60), { request: "r", firstAlone: true });
    expect(shares[0]).toHaveLength(1);
    expect(shares.flat()).toHaveLength(60);
  });

  describe("with files", () => {
    let root = "";
    beforeAll(() => {
      root = mkdtempSync(path.join(tmpdir(), "omega-shares-"));
      mkdirSync(path.join(root, "big", "node_modules"), { recursive: true });
      mkdirSync(path.join(root, "thin", "node_modules"), { recursive: true });
      for (let i = 0; i < 12; i += 1) {
        writeFileSync(path.join(root, `large-${i}.txt`), "x".repeat(40_000));
        writeFileSync(path.join(root, `small-${i}.txt`), "x".repeat(40));
      }
      writeFileSync(path.join(root, "big", "a.txt"), "x".repeat(40_000));
      writeFileSync(path.join(root, "thin", "node_modules", "a.txt"), "x".repeat(40_000));
    });
    afterAll(() => rmSync(root, { recursive: true, force: true }));
    const read = (name: string): PlannedPart[] =>
      Array.from({ length: 12 }, (_, i) => ({ text: `read ./${name}-${i}.txt` }));

    it("counts the files a part names", () => {
      expect(share(read("large"), "read them", root)).toHaveLength(12);
      expect(share(read("small"), "read them", root)).toHaveLength(8);
      expect(share(read("missing"), "read them", root)).toHaveLength(8);
    });

    it("counts a directory by what is in it, without its dependencies", () => {
      const dirs = (name: string): PlannedPart[] => [
        { text: `review ./${name}` },
        ...read("small"),
      ];
      expect(
        share(dirs("big"), "review", root).find((s) => s[0]!.text.includes("big")),
      ).toHaveLength(1);
      expect(share(dirs("thin"), "review", root)).toHaveLength(8);
    });
  });
});

describe("the members a request asks for", () => {
  it.each([
    ["Compare the 60 clients, one member per client", Number.POSITIVE_INFINITY],
    ["Review the modules with a separate agent for each", Number.POSITIVE_INFINITY],
    ["Every file gets its own worker", Number.POSITIVE_INFINITY],
    ["Use 20 agents to check the 60 areas", 20],
    ["Split it across 12 workers", 12],
    ["Compare the 60 clients", undefined],
    ["Design a system with 8 agents and a queue", undefined],
    ["Explain what the agents do in this repo", undefined],
  ])("%s", (request, members) => {
    expect(membersAskedFor(request)).toBe(members);
  });
});

it("says how many members work on how many parts, and how to set a budget", () => {
  expect(plannedTeamText({ members: 8, parts: 60 }, "--token-budget sets one")).toBe(
    "8 members for 60 parts, small parts share a member. No budget is set: --token-budget sets one.",
  );
  expect(plannedTeamText({ members: 1, parts: 1 })).toBe("1 member for 1 part.");
});

const promptOf = (request: ModelRequest): string =>
  request.messages
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
    .join("\n");

/** Plans `plan`; each member's answer names the parts it was given; the join lists all it was handed. */
function team(plan: object, answer?: (input: ElasticMemberRunnerInput) => string) {
  const seen: ElasticMemberRunnerInput[] = [];
  const provider: ModelProvider = {
    id: "scripted-shares",
    supports: ["text"],
    async generate(request) {
      const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
      if (request.agent.id === "elastic-decomposer")
        return { content: JSON.stringify(plan), usage };
      return {
        content: [...new Set(promptOf(request).match(/did \w+ \d+\b/gu) ?? [])].join(", "),
        usage,
      };
    },
  };
  const memberRunner = async (input: ElasticMemberRunnerInput) => {
    seen.push(input);
    return (
      answer?.(input) ??
      (input.unit.subtask.match(/check \w+ \d+/gu) ?? [])
        .map((part) => part.replace("check", "did"))
        .join(", ")
    );
  };
  return { provider, memberRunner, seen };
}
const subtasks = (count: number): string[] => some(count).map((part) => part.text);
const answered = (text: string): number => new Set(text.match(/did area \d+/gu) ?? []).size;

describe("an elastic turn", () => {
  it("answers all 60 small parts with 8 members and says so before the first one starts", async () => {
    const { provider, memberRunner, seen } = team({ subtasks: subtasks(60), why: "one per area" });
    const planned: object[] = [];
    const result = await runElasticSocietyChatTurn({
      text: "Check the 60 areas",
      provider,
      memberRunner,
      splitByParts: true,
      onPlanned: (plan) => planned.push({ ...plan, started: seen.length }),
    });
    expect(planned).toEqual([{ members: 8, parts: 60, started: 0 }]);
    expect(seen).toHaveLength(8);
    expect(answered(result.text)).toBe(60);
    expect(result.elasticPlan).toMatchObject({ members: 8 });
    expect(result.elasticPlan?.parts).toHaveLength(60);
  });

  it.each([
    ["one per part", Number.POSITIVE_INFINITY, 60],
    ["a number", 20, 20],
  ])("uses the members a person asks for: %s", async (_, maxMembers, members) => {
    const { provider, memberRunner, seen } = team({ subtasks: subtasks(60) });
    const result = await runElasticSocietyChatTurn({
      text: "Check the 60 areas",
      provider,
      memberRunner,
      splitByParts: true,
      maxMembers,
    });
    expect(seen).toHaveLength(members);
    expect(answered(result.text)).toBe(60);
  });

  it("runs 60 large parts with 60 members", async () => {
    const { provider, memberRunner, seen } = team({ subtasks: subtasks(60), large: "all" });
    await runElasticSocietyChatTurn({
      text: "Check the 60 areas",
      provider,
      memberRunner,
      splitByParts: true,
    });
    expect(seen).toHaveLength(60);
  });

  it("sends the file tools only where the plan needs them", async () => {
    const { provider, memberRunner, seen } = team({ subtasks: subtasks(3), files: [2] });
    await runElasticSocietyChatTurn({
      text: "Check the 3 areas",
      provider,
      memberRunner,
      splitByParts: true,
    });
    expect(seen.map((m) => [m.unit.id, m.needsFiles]).sort()).toEqual([
      ["u0", false],
      ["u1", undefined],
      ["u2", false],
    ]);
  });

  it("sends them when the plan does not say, or says no though the request names files", async () => {
    for (const [plan, goalNeedsWorkspace] of [
      [{}, false],
      [{ files: [] }, true],
    ] as const) {
      const { provider, memberRunner, seen } = team({ subtasks: subtasks(2), ...plan });
      await runElasticSocietyChatTurn({
        text: "Check the 2 areas",
        provider,
        memberRunner,
        splitByParts: true,
        goalNeedsWorkspace,
      });
      expect(seen.map((m) => m.needsFiles)).toEqual([undefined, undefined]);
    }
  });

  it("gives a member the file tools after all when it says that it has none", async () => {
    const { provider, memberRunner, seen } = team({ subtasks: subtasks(2), files: [] }, (input) =>
      input.needsFiles === false
        ? "I do not have access to the files."
        : `did ${input.unit.subtask.slice(6)}`,
    );
    const result = await runElasticSocietyChatTurn({
      text: "Check the 2 areas",
      provider,
      memberRunner,
      splitByParts: true,
    });
    expect(seen).toHaveLength(4);
    expect(answered(result.text)).toBe(2);
  });
});
