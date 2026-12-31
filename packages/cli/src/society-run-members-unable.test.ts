/**
 * `omega society run --route fixed|tree` reports what its members did, as `--route elastic` does
 * (society-run-honest.test.ts). A run whose members all returned `{"findings":[]}`, or wrote that they had no access to
 * the files, was `deliverable: true` and exited 0, and the synthesis of the fixed route said that all was well.
 *
 * - No member did its part: not delivered, exit 1, with the reason, and no member is "ok".
 * - Some did not: `deliverable` is false, `terminatedBy` and stderr name their parts, the work is printed, exit 0.
 * - A member that failed ends the run as before.
 * - A real answer is delivered, also from a member that says it could open nothing but the text it was given.
 *
 * The model is scripted and never calls a tool.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ModelProvider } from "@omega/core";
import { societyCommand, type SocietyCommandIo } from "./society-command.js";

const SAYS_ALL_IS_WELL = "All of it was reviewed, and nothing is wrong.";
const FOUND = "The parser checks every index before use, so no input reads past the end.";
const EMPTY = '{"findings":[]}';
const NO_ACCESS = "I don't have access to the files in the workspace.";
const GOAL = "Compare how the parser and the writer treat an empty list";
const FILE_GOAL = "Audit alpha.ts for bugs";
const PARTS = [
  ["s1", "inspect the parser", "researcher"],
  ["s2", "inspect the writer", "implementer"],
] as const;
const PLAN = JSON.stringify({
  mode: "society",
  subtasks: PARTS.map(([id, objective, role]) => ({
    id,
    objective,
    role,
    dependsOn: [],
    successCriterion: "done",
  })),
});

let workspace: string;
beforeAll(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "omega-society-unable-"));
  await writeFile(path.join(workspace, "alpha.ts"), "export const value = 1;\n");
  await import("./society/society-turn.js");
}, 120_000);
afterAll(async () => {
  await rm(workspace, { recursive: true, force: true });
});

interface Report {
  deliverable: boolean;
  terminatedBy: string | null;
  result: string;
  members: { id: string; status: string; reason?: string }[];
  unfinished?: { part: string; reason: string }[];
}

/** Runs the plan above; `member` answers for one part of it, and throws to fail. */
async function run(route: string, member: (part: string) => string, goal = GOAL, plan = PLAN) {
  const { code, out, err } = await started(route, member, goal, plan, "--json");
  return { code, err, report: JSON.parse(out) as Report };
}

async function started(
  route: string,
  member: (part: string) => string,
  goal: string,
  plan: string,
  ...more: string[]
) {
  let [out, err] = ["", ""];
  const provider: ModelProvider = {
    id: "scripted-model",
    supports: ["text"],
    async generate({ agent, messages }) {
      const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
      if (/planner/u.test(agent.id)) return { content: plan, usage };
      if (!agent.name.startsWith("worker-")) return { content: SAYS_ALL_IS_WELL, usage };
      const text = JSON.stringify(messages) + agent.instructions;
      const part = PARTS.find(([, objective]) => text.includes(objective))?.[1] ?? "";
      return { content: member(part), usage };
    },
  };
  const io: SocietyCommandIo = {
    stdout: { write: (chunk: string) => ((out += chunk), true) },
    stderr: { write: (chunk: string) => ((err += chunk), true) },
    env: { HOME: workspace, OMEGA_HOME: path.join(workspace, ".omega-home") },
    workspaceRoot: workspace,
    isTty: false,
    resolveModel: async () => ({ ok: true, provider }),
  };
  const code = await societyCommand(["run", "--goal", goal, "--route", route, ...more], io);
  return { code, out, err };
}

describe.each(["fixed", "tree"])("omega society run --route %s", (route) => {
  it.each([
    ["an empty result", EMPTY, GOAL, "returned an empty result"],
    ["no access to the files", NO_ACCESS, FILE_GOAL, "said it could not do its part"],
  ])("is not delivered when every member has %s", async (_what, answer, goal, why) => {
    const { code, err, report } = await run(route, () => answer, goal);
    expect(code, err).toBe(1);
    expect(report.deliverable).toBe(false);
    expect(report.terminatedBy).toMatch(/^no member could do its part \(2 of 2; /u);
    expect(report.terminatedBy).toContain(why);
    expect(report.members.map(({ status }) => status)).toEqual(["failed", "failed"]);
    for (const { reason } of report.members) expect(reason).toContain(why);
    expect(report.result).toMatch(/^Not done: no member could do its part/u);
    const lines = await started(route, () => answer, goal, PLAN);
    expect(lines.err.match(/failed: member could not do its part/gu)).toHaveLength(2);
    expect(lines.err).not.toContain("finished");
  });

  it("names the part that one member did not do, and keeps the work of the other", async () => {
    const { code, err, report } = await run(route, (part) =>
      part === "inspect the writer" ? EMPTY : FOUND,
    );
    expect(code, err).toBe(0);
    expect(report.deliverable).toBe(false);
    expect(report.terminatedBy).toMatch(
      /^1 of 2 parts were not done by their members, so they are not covered: \S+ "inspect the writer" returned an empty result/u,
    );
    expect(err).toContain(`society run: the result is not complete: ${report.terminatedBy}`);
    expect(report.members.map(({ status }) => status).sort()).toEqual(["failed", "ok"]);
    expect(report.unfinished?.map(({ part }) => part)).toEqual(["inspect the writer"]);
    expect(report.result).toContain(route === "fixed" ? SAYS_ALL_IS_WELL : FOUND);
    expect(report.result).toContain("_Partial result: 1 of 2 parts");
  });

  it("is not delivered when a member fails, and still names the one that did nothing", async () => {
    const { code, report } = await run(route, (part) => {
      if (part === "inspect the writer") return EMPTY;
      throw Object.assign(new Error("the request is not valid"), { status: 400 });
    });
    expect(code).toBe(1);
    expect(report.deliverable).toBe(false);
    expect(report.members.filter(({ status }) => status !== "failed")).toEqual([]);
    expect(JSON.stringify(report.members)).toContain("returned an empty result");
    expect(report.unfinished?.map(({ part }) => part)).toContain("inspect the writer");
  });

  it("is not delivered when no plan came back and the members did nothing", async () => {
    const { code, report } = await run(route, () => EMPTY, GOAL, "There is no plan.");
    expect(code).toBe(1);
    expect(report.terminatedBy).toMatch(/^no member could do its part/u);
  });

  it.each([
    ["short findings", "No bugs found.", FILE_GOAL],
    ["findings", FOUND, GOAL],
    [
      "an answer from the text that came with the goal",
      `I don't have access to the repository. ${FOUND}`,
      FILE_GOAL,
    ],
    ["a remark about access on a goal without files", `${NO_ACCESS} ${FOUND}`, GOAL],
  ])("delivers %s", async (_what, answer, goal) => {
    const { code, err, report } = await run(route, () => answer, goal);
    expect(code, err).toBe(0);
    expect(report).toMatchObject({ deliverable: true, terminatedBy: null });
    expect(report.members.map(({ status }) => status)).toEqual(["ok", "ok"]);
  });
});
