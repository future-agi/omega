import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  directoryTrustAllowsRelaxations,
  recordDirectoryTrustDecision,
  savedDirectoryTrustDecision,
  type DirectoryTrustDecision
} from "./directory-trust.js";
import {
  LINE_MODE_TRUST_NO_CHANGE,
  LINE_MODE_TRUST_QUESTION,
  runLineModeTrustCard
} from "./directory-trust-line-card.js";

const cleanup: (() => void)[] = [];

afterEach(() => {
  for (const undo of cleanup.splice(0)) undo();
});

async function askCard(
  answers: readonly (string | undefined)[],
  options: { readonly setup?: (workspace: string, env: NodeJS.ProcessEnv) => void; readonly atStart?: boolean; readonly isHome?: boolean } = {}
): Promise<{
  readonly decision: DirectoryTrustDecision | undefined;
  readonly output: string;
  readonly questions: readonly string[];
  readonly sent: readonly string[];
  readonly workspace: string;
  readonly env: NodeJS.ProcessEnv;
}> {
  const home = mkdtempSync(path.join(tmpdir(), "omega-line-card-home-"));
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-line-card-ws-"));
  cleanup.push(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });
  const env: NodeJS.ProcessEnv = { ...process.env, OMEGA_HOME: home, ...(options.isHome === true ? { HOME: workspace } : {}) };
  options.setup?.(workspace, env);
  const chunks: string[] = [];
  const questions: string[] = [];
  const sent: string[] = [];
  let index = 0;
  const decision = await runLineModeTrustCard({
    workspaceRoot: workspace,
    env,
    ...(options.atStart === true ? { atStart: true } : {}),
    write: (text) => {
      chunks.push(text);
    },
    send: (message) => void sent.push(message),
    readAnswer: async (question) => {
      questions.push(question);
      const next = index < answers.length ? answers[index] : undefined;
      index += 1;
      return next;
    }
  });
  return { decision, output: chunks.join(""), questions, sent, workspace, env };
}

const UNCHANGED = /Nothing changed: this folder is not trusted until you say so\.\s+The\s+next\s+chat\s+here\s+asks\s+again\./u;

describe("directory-trust-line-card", () => {
  it("shows [trust] in place of [t] and stays within 80 columns", () => {
    expect(LINE_MODE_TRUST_QUESTION).toContain("[trust]");
    expect(LINE_MODE_TRUST_QUESTION).not.toContain("[t]");
    expect(LINE_MODE_TRUST_QUESTION).toContain("[d] don't trust");
    expect(LINE_MODE_TRUST_QUESTION).toContain("[p] preview");
    expect(LINE_MODE_TRUST_QUESTION).toContain("[Enter] decide later");
    expect(LINE_MODE_TRUST_QUESTION.length).toBeLessThanOrEqual(80);
  });

  it("explains what Enter does before asking (nothing at /trust, not now at a start)", async () => {
    const run = await askCard([""]);
    expect(run.decision).toBeUndefined();
    expect(run.output).toContain("Enter: nothing changes.");
    const start = await askCard([""], { atStart: true });
    expect(start.output).toContain("Enter: not now, nothing more is allowed, and the next chat here asks again.");
  });

  it('a buffered "t\\n" does not trust, explains why, and re-asks once', async () => {
    const run = await askCard(["t\n"]);
    expect(run.decision).toBeUndefined();
    expect(run.questions).toEqual([LINE_MODE_TRUST_QUESTION, LINE_MODE_TRUST_QUESTION]);
    expect(run.output).toContain("Type trust to trust this folder; t is not enough.");
    expect(run.output).toMatch(UNCHANGED);
    expect(savedDirectoryTrustDecision({ workspaceRoot: run.workspace, env: run.env })).toBeUndefined();
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: run.workspace, env: run.env })).toBe(false);
  });

  it('a repeated "t\\n" re-asks only once and falls back to undecided reduced', async () => {
    const run = await askCard(["t\n", "t\n"]);
    expect(run.decision).toBeUndefined();
    expect(run.questions).toEqual([LINE_MODE_TRUST_QUESTION, LINE_MODE_TRUST_QUESTION]);
    expect(run.output.split("Type trust to trust this folder; t is not enough.").length - 1).toBe(1);
    expect(run.output).toMatch(UNCHANGED);
    expect(savedDirectoryTrustDecision({ workspaceRoot: run.workspace, env: run.env })).toBeUndefined();
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: run.workspace, env: run.env })).toBe(false);
  });

  it("does not repeat the answer at a start, where the safety line follows", async () => {
    const later = await askCard([""], { atStart: true });
    expect(later.output).not.toMatch(UNCHANGED);
    const trusted = await askCard(["trust\n"], { atStart: true });
    expect(trusted.output).not.toContain("Trusted from now on");
    expect(savedDirectoryTrustDecision({ workspaceRoot: trusted.workspace, env: trusted.env })).toBe("trusted");
  });

  it("gives a sentence on as a message, and nothing else", async () => {
    for (const atStart of [true, false]) {
      for (const [answer, sent] of [
        ["1. fix the login page\n", ["1. fix the login page"]],
        ["Trust me, fix it\n", ["Trust me, fix it"]],
        ["修\n", ["修"]],
        ["/help\n", ["/help"]],
        ["continue\n", ["continue"]],
        ["\n", []],
        ["3\n", []],
        ["later\n", []],
        ["yes\n", []],
        ["d\n", []],
        ["trust\n", []],
      ] as const) {
        const run = await askCard([answer], { atStart });
        expect([answer, run.sent]).toEqual([answer, sent]);
        if (sent.length > 0) {
          expect(savedDirectoryTrustDecision({ workspaceRoot: run.workspace, env: run.env })).toBeUndefined();
          expect(run.output).toContain(atStart ? "You have not said whether you trust" : LINE_MODE_TRUST_NO_CHANGE);
        }
      }
    }
  });

  it("in the home folder it trusts for this chat only, and says so", async () => {
    for (const [answer, decision] of [["trust\n", "trusted"], ["d\n", "reduced"], ["\n", undefined]] as const) {
      const run = await askCard([answer], { isHome: true });
      expect(run.output).toContain("so this counts for this chat only.");
      expect(run.output).not.toMatch(/asks again|can keep your answer/u);
      expect(run.output.replace(/\s+/gu, " ")).toContain("The next chat here does not trust it.");
      expect(run.decision).toBe(decision);
      expect(directoryTrustAllowsRelaxations({ workspaceRoot: run.workspace, env: run.env })).toBe(decision === "trusted");
      expect(savedDirectoryTrustDecision({ workspaceRoot: run.workspace, env: run.env })).toBeUndefined();
    }
  });

  it("names a yes for the home folder that was saved for good, and only [d] ends it", async () => {
    for (const [answer, saved] of [["trust\n", "trusted"], ["\n", "trusted"], ["d\n", "reduced"]] as const) {
      const setup = (workspaceRoot: string, env: NodeJS.ProcessEnv): void =>
        void recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "older", env });
      const run = await askCard([answer], { isHome: true, setup });
      expect(run.output).toContain("You have trusted your home folder for good. [d] takes that back.");
      expect(run.output).not.toMatch(/for this chat only|until you say so|The\s+next\s+chat/u);
      expect(savedDirectoryTrustDecision({ workspaceRoot: run.workspace, env: run.env })).toBe(saved);
      expect(directoryTrustAllowsRelaxations({ workspaceRoot: run.workspace, env: run.env })).toBe(saved === "trusted");
    }
  });

  it('"trust\\n" trusts and records the decision', async () => {
    const run = await askCard(["trust\n"]);
    expect(run.decision).toBe("trusted");
    expect(run.questions).toEqual([LINE_MODE_TRUST_QUESTION]);
    expect(savedDirectoryTrustDecision({ workspaceRoot: run.workspace, env: run.env })).toBe("trusted");
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: run.workspace, env: run.env })).toBe(true);
  });

  it('"TRUST \\n" trusts (case-insensitive and trimmed)', async () => {
    const run = await askCard(["TRUST \n"]);
    expect(run.decision).toBe("trusted");
    expect(run.questions).toEqual([LINE_MODE_TRUST_QUESTION]);
    expect(savedDirectoryTrustDecision({ workspaceRoot: run.workspace, env: run.env })).toBe("trusted");
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: run.workspace, env: run.env })).toBe(true);
  });

  it('"t\\n" then "trust\\n" trusts on the re-ask', async () => {
    const run = await askCard(["t\n", "trust\n"]);
    expect(run.decision).toBe("trusted");
    expect(run.questions).toEqual([LINE_MODE_TRUST_QUESTION, LINE_MODE_TRUST_QUESTION]);
    expect(run.output).toContain("Type trust to trust this folder; t is not enough.");
    expect(savedDirectoryTrustDecision({ workspaceRoot: run.workspace, env: run.env })).toBe("trusted");
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: run.workspace, env: run.env })).toBe(true);
  });

  it('"d\\n" and "don\'t trust\\n" run reduced and record the decision', async () => {
    for (const answer of ["d\n", "don't trust\n"]) {
      const run = await askCard([answer]);
      expect(run.decision).toBe("reduced");
      expect(run.questions).toEqual([LINE_MODE_TRUST_QUESTION]);
      expect(savedDirectoryTrustDecision({ workspaceRoot: run.workspace, env: run.env })).toBe("reduced");
      expect(directoryTrustAllowsRelaxations({ workspaceRoot: run.workspace, env: run.env })).toBe(false);
    }
  });

  it('"p\\n" previews by name only and asks again before trusting on "trust\\n"', async () => {
    const marker = "SYNTHETIC-PREVIEW-BODY-MARKER";
    const run = await askCard(["p\n", "trust\n"], {
      setup: (workspace) => {
        writeFileSync(path.join(workspace, "AGENTS.md"), `# Notes\n${marker}\n`, "utf8");
      }
    });
    expect(run.decision).toBe("trusted");
    expect(run.questions).toEqual([LINE_MODE_TRUST_QUESTION, LINE_MODE_TRUST_QUESTION]);
    expect(run.output).toContain("AGENTS.md");
    expect(run.output).not.toContain(marker);
    expect(savedDirectoryTrustDecision({ workspaceRoot: run.workspace, env: run.env })).toBe("trusted");
  });

  it("Enter, end of input, and 't\\n' then Enter keep the undecided reduced default", async () => {
    for (const sequence of [[""], [undefined], ["t\n", ""]] as const) {
      const run = await askCard(sequence);
      expect(run.decision).toBeUndefined();
      expect(run.output).toMatch(UNCHANGED);
      expect(savedDirectoryTrustDecision({ workspaceRoot: run.workspace, env: run.env })).toBeUndefined();
      expect(directoryTrustAllowsRelaxations({ workspaceRoot: run.workspace, env: run.env })).toBe(false);
    }
  });
});
