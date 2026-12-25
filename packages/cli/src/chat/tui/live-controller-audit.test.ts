/** The completion audit, teams and a chat opened again. */
import { describe, expect, it, beforeEach, afterEach, onTestFinished, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  InMemoryDurableRunStore,
  LocalSandbox,
  type ModelRequest,
  type OmegaExecutionCompositionAttestation,
} from "@omega/core";
import {
  TUI_STRICT_TASK_FORGE_CONTROL_TOOL_NAMES,
  TUI_STRICT_TASK_TOOL_CAP_WITNESS_ENV,
  TUI_STRICT_TASK_TOOL_CAP_WITNESS_PROTOCOL,
  TUI_RUNTIME_ROUTE_WITNESS_ENV,
  type LiveControllerLifecycleEvent,
} from "./live-controller.js";
import { nodeHasStablePermissionModel } from "../forged-tools.js";
import { CHAT_TRANSCRIPT_METADATA_KEY, persistTranscript } from "../session-controls.js";
import { ALPHA_PARITY_COMPLETION_INSTRUCTIONS } from "@omega/agent-harness/agent";
import { CHAT_EXECUTION_COMPOSITION_ATTESTATION_METADATA_KEY } from "../session-runtime.js";
import {
  preflightedDockerIsolation,
  createLiveTuiController,
  shutdownTestControllers,
  createGitTestWorkspace,
  removeTestWorkspace,
  FixtureProvider,
  PlanningFixtureProvider,
  StrictForgeSurfaceProbeProvider,
  SupportedCandidateResolutionProvider,
  CapturingProvider,
  HangUntilAbortProvider,
  HangGenerateUntilAbortProvider,
  ElasticToolUseProvider,
  ElasticSingleSourceProvider,
  RedGreenFixProvider,
  SingleToolCallProvider,
  collector,
  assistantMessagesText,
  tick,
  SLOW_TURN_SETTLE_TIMEOUT_MS,
  SLOW_TURN_FOLLOW_UP_TIMEOUT_MS,
  SLOW_TURN_TEST_TIMEOUT_MS,
  latestWorkflowReceipt,
  settledTurnCount,
  fileOmegaHome,
  SOCIETY_TURN_TEST_TIMEOUT_MS,
  societyTurnWaitBudget,
  trustForOmegaStores,
  useLiveControllerHooks,
} from "./live-controller.test-helper.js";

useLiveControllerHooks();

describe("live TUI controller (real runtime turn)", () => {
  let workspaceRoot: string;
  beforeEach(async () => {
    workspaceRoot = await createGitTestWorkspace("omega-live-runtime-");
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await removeTestWorkspace(workspaceRoot);
  });

  describe("proportional completion audit (TUI-RR pace)", () => {
    const BUGFIX_TASK =
      "The test in this repo fails. Run it, find the bug, fix it, and rerun the test.";

    async function runBugfixTurn(
      provider: RedGreenFixProvider,
      env: Record<string, string> = {},
      testFile = "calc.test.js",
      turn: {
        readonly task?: string;
        readonly args?: readonly string[];
        readonly completionAudit?: "full";
        readonly withoutGit?: boolean;
      } = {},
    ) {
      await writeFile(
        path.join(workspaceRoot, "calc.js"),
        "function add(a, b) { return a - b; }\nmodule.exports = { add };\n",
      );
      await writeFile(
        path.join(workspaceRoot, testFile),
        "const assert = require('assert');\nassert.strictEqual(require('./calc').add(2, 3), 5);\nconsole.log('PASS');\n",
      );
      await writeFile(
        path.join(workspaceRoot, "test"),
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${testFile}\n`,
        { mode: 0o755 },
      );
      // Committed, so the skeptic's workspace diff (against HEAD) is exactly this turn's change.
      execFileSync("git", ["-C", workspaceRoot, "add", "-A"], { stdio: "ignore" });
      // --allow-empty: a later turn in the same workspace can leave nothing new to commit now that
      // Omega's own .omega/ state ignores itself (omega-dir-gitignore.ts).
      execFileSync(
        "git",
        ["-C", workspaceRoot, "commit", "--quiet", "--allow-empty", "-m", "bugfix fixture"],
        { stdio: "ignore" },
      );
      // A workspace git cannot diff: the skeptic then reviews without the diff.
      if (turn.withoutGit === true)
        await rm(path.join(workspaceRoot, ".git"), {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 50,
        });
      const c = collector();
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot, env },
        args: [
          "--model",
          "fixture",
          "--dangerously-allow-all-tools",
          "--max-retries",
          "0",
          ...(turn.args ?? []),
        ],
        workspaceRoot,
        ...(turn.completionAudit !== undefined ? { completionAudit: turn.completionAudit } : {}),
      });
      c.handlers.onApproval = (request) => {
        controller.resolveApproval(request.id, "once");
      };
      await controller.start(c.handlers);
      controller.setWorkflowMode?.("direct");
      controller.submit(turn.task ?? BUGFIX_TASK);
      await vi.waitFor(
        () => {
          expect(settledTurnCount(c.status)).toBe(1);
        },
        { timeout: 20_000 },
      );
      expect(await readFile(path.join(workspaceRoot, "calc.js"), "utf8")).toContain(
        "return a + b;",
      );
      expect(c.tools.filter((tool) => tool.id === "rg-green" && tool.state === "ok")).toHaveLength(
        1,
      );
      return { c, controller };
    }

    /** What the chat says about the check of a turn. */
    const checkLines = (c: { readonly messages: readonly { readonly text: string }[] }): string[] =>
      c.messages
        .map((message) => message.text)
        .filter((text) => /^⚠ (?:Not verified|The last test run|An independent)/u.test(text));

    it("a red→green turn spends no gate and no critic, and exactly one skeptic pass that sees the evidence and the diff", async () => {
      const provider = new RedGreenFixProvider(true);
      const { c } = await runBugfixTurn(provider);

      expect(
        c.tools.filter((tool) => tool.id === "rg-red" && tool.state === "failed"),
      ).toHaveLength(1);
      expect(provider.criticRuns).toBe(0);
      expect([...provider.gateHeaders]).toEqual([]);
      expect(provider.skepticCalls).toBe(1);
      expect(provider.repairRound).toBe(false);
      const [prompt] = provider.skepticPrompts;
      expect(prompt).toContain('Failed before the run\'s first workspace edit: "./test"');
      expect(prompt).toContain('Passed after the run\'s last workspace edit: "./test"');
      expect(prompt).toContain(
        "-function add(a, b) { return a - b; }\n+function add(a, b) { return a + b; }",
      );
      expect(prompt).toContain("Check the diff and the evidence for test tampering");
      expect(c.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(
        "Fixed add in calc.js; ./test passes.",
      );
      expect(c.messages.some((message) => message.text.startsWith("⚠ An independent check"))).toBe(
        false,
      );
      const receipt = c.messages.find((message) =>
        message.text.startsWith("Completion audit satisfied by red→green evidence"),
      );
      expect(receipt?.text).toContain(
        "`./test` failed before the first edit and passes after the last",
      );
      expect(receipt?.text).toContain("the skeptic reviewed the diff once and accepted it");
      expect(receipt?.verboseOnly).toBe(true);
    }, 40_000);

    it("a red→green turn whose test was weakened unnoticed still meets the skeptic: its objection is the caveat, never a repair round", async () => {
      // `calc.check.js` is a test red→green cannot recognise by name, so the turn keeps its evidence
      // and skips the gates and the critic. The skeptic is the net: it sees the weakened assertion.
      const provider = new RedGreenFixProvider(true, "calc.check.js", "object");
      const { c } = await runBugfixTurn(provider, {}, "calc.check.js");

      expect(c.tools.filter((tool) => tool.id === "rg-tamper" && tool.state === "ok")).toHaveLength(
        1,
      );
      expect(provider.criticRuns).toBe(0);
      expect([...provider.gateHeaders]).toEqual([]);
      expect(provider.skepticCalls).toBe(1);
      expect(provider.repairRound).toBe(false);
      const [prompt] = provider.skepticPrompts;
      expect(prompt).toContain('Failed before the run\'s first workspace edit: "./test"');
      expect(prompt).toContain("diff --git a/calc.check.js b/calc.check.js");
      expect(prompt).toContain(
        "-assert.strictEqual(require('./calc').add(2, 3), 5);\n+assert.ok(true);",
      );
      expect(c.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(
        "Fixed add in calc.js; ./test passes.",
      );
      expect(
        c.messages.filter((message) => message.role === "system").map((message) => message.text),
      ).toContain(
        "⚠ An independent check could not confirm this: calc.check.js was weakened to assert.ok(true), so ./test no longer checks add.",
      );
      expect(
        c.messages.some((message) =>
          message.text.startsWith("Completion audit satisfied by red→green evidence"),
        ),
      ).toBe(false);
    }, 40_000);

    it("a turn with no reproducer keeps the skeptic's repair round", async () => {
      const provider = new RedGreenFixProvider(false, false, "object");
      await runBugfixTurn(provider);

      expect(provider.repairRound).toBe(true);
      expect(provider.skepticCalls).toBeGreaterThanOrEqual(2);
      expect(provider.criticRuns).toBe(0);
    }, 40_000);

    it("an answer the skeptic refused stays on the screen with what was found, and the agent hears that the person has it", async () => {
      const provider = new RedGreenFixProvider(false, false, "object once");
      provider.answerAfterRepair = "calc.js adds now. Run ./test to see it.";
      const { c } = await runBugfixTurn(provider);

      const said = c.messages
        .filter((message) => message.role === "assistant" || message.text.startsWith("↻"))
        .map((message) => message.text);
      expect(said).toEqual([
        "Fixed add in calc.js; ./test passes.",
        "↻ A second look found: calc.test.js was weakened to assert.ok(true), so ./test no longer checks add. Omega works on it; its last answer follows.",
        "calc.js adds now. Run ./test to see it.",
      ]);
      expect(provider.sentBackWith).toContain("They have your answer on the screen.");
      expect(provider.sentBackWith).toContain("what you made, where it is, how to open or run it");
      expect(checkLines(c)).toEqual([]);
    }, 40_000);

    it("an answer that is delivered although the skeptic refused it is not shown twice", async () => {
      const provider = new RedGreenFixProvider(true, "calc.check.js", "object");
      const { c } = await runBugfixTurn(provider, {}, "calc.check.js");

      expect(
        c.messages.filter((message) => message.role === "assistant").map((message) => message.text),
      ).toEqual(["Fixed add in calc.js; ./test passes."]);
      expect(c.messages.some((message) => message.text.startsWith("↻"))).toBe(false);
    }, 40_000);

    it("a turn with no reproducer gets one check, the skeptic's: no gate and no critic", async () => {
      const provider = new RedGreenFixProvider(false);
      const { c } = await runBugfixTurn(provider);

      expect([...provider.gateHeaders]).toEqual([]);
      expect(provider.criticRuns).toBe(0);
      expect(provider.skepticCalls).toBe(1);
      expect(checkLines(c)).toEqual([]);
      expect(
        c.messages.some((message) =>
          message.text.startsWith("Completion audit satisfied by red→green evidence"),
        ),
      ).toBe(false);
    }, 40_000);

    it("a request with two wishes is reminded of them once, after the first edit, and checked once", async () => {
      const provider = new RedGreenFixProvider(false);
      await runBugfixTurn(provider, {}, "calc.test.js", {
        task: "Fix the bug in calc.js and add a comment to the function.",
      });

      expect([...provider.gateHeaders]).toEqual(["[implementation completion gate]"]);
      expect(provider.criticRuns).toBe(0);
      expect(provider.skepticCalls).toBe(1);
    }, 40_000);

    const PLAIN_WORDS = [
      "that is wrong, it should return 5",
      "no, it should add",
      "make it blue",
      "undo that and use a loop",
      "why does the login fail? fix it",
    ];

    it("code changed after plain words is judged by the skeptic, once: no gate, no critic, no line", async () => {
      for (const task of PLAIN_WORDS) {
        const provider = new RedGreenFixProvider(false);
        const { c } = await runBugfixTurn(provider, {}, "calc.test.js", { task });

        expect(provider.skepticCalls, task).toBe(1);
        expect(provider.criticRuns, task).toBe(0);
        expect([...provider.gateHeaders], task).toEqual([]);
        expect(checkLines(c), task).toEqual([]);
        expect(
          c.tools.map((tool) => tool.id).filter((id) => id.startsWith("rg-critic")),
          task,
        ).toEqual([]);
      }
    }, 120_000);

    it("a turn that only takes something back gets no check of any kind", async () => {
      for (const task of ["undo that", "take that back"]) {
        const provider = new RedGreenFixProvider(true, false, "object");
        const { c } = await runBugfixTurn(provider, {}, "calc.test.js", { task });

        expect(
          [provider.skepticCalls, provider.criticRuns, provider.gateHeaders.size],
          task,
        ).toEqual([0, 0, 0]);
        expect(checkLines(c), task).toEqual([]);
      }
    }, 80_000);

    it("plain words whose check gave no answer: one line says so, and no critic starts", async () => {
      for (const reproduceFirst of [false, true]) {
        const provider = new RedGreenFixProvider(reproduceFirst, false, "throw");
        const { c } = await runBugfixTurn(provider, {}, "calc.test.js", { task: PLAIN_WORDS[0]! });

        expect(provider.criticRuns).toBe(0);
        expect(checkLines(c)).toEqual([
          "⚠ Not verified: the independent check could not run (its model call failed)",
        ]);
      }
    }, 80_000);

    it("a critic that used no tool has looked at nothing, and the chat says so", async () => {
      const provider = new RedGreenFixProvider(true, false, "throw");
      const { c } = await runBugfixTurn(provider);

      expect(provider.criticRuns).toBe(1);
      expect(checkLines(c)).toEqual([
        "⚠ Not verified: the independent check could not run (its model call failed)",
      ]);
    }, 40_000);

    it("with every check on, the line is the second model's word on the final state, not the critic's", async () => {
      const provider = new RedGreenFixProvider(true, false, "throw");
      provider.critic = "tests";
      const { c } = await runBugfixTurn(provider, { OMEGA_CHAT_COMPLETION_AUDIT: "always" });

      expect(provider.criticRuns).toBeGreaterThanOrEqual(1);
      expect(checkLines(c)).toEqual([
        "⚠ Not verified: the independent check could not run (its model call failed)",
      ]);
    }, 40_000);

    it("a change that nobody could look at says so in one line", async () => {
      const provider = new RedGreenFixProvider(true, false, "throw");
      provider.critic = "throws";
      const { c } = await runBugfixTurn(provider);

      expect(checkLines(c)).toEqual([
        "⚠ Not verified: the independent check could not run (its model call failed)",
      ]);
    }, 40_000);

    it("a red→green turn that also edited the test gets the skeptic, which sees the evidence and the test diff", async () => {
      const provider = new RedGreenFixProvider(true, "calc.test.js");
      const { c } = await runBugfixTurn(provider);

      expect(
        c.tools.filter((tool) => tool.id === "rg-red" && tool.state === "failed"),
      ).toHaveLength(1);
      expect(c.tools.filter((tool) => tool.id === "rg-tamper" && tool.state === "ok")).toHaveLength(
        1,
      );
      expect([...provider.gateHeaders]).toEqual([]);
      expect(provider.criticRuns).toBe(0);
      expect(provider.skepticCalls).toBe(1);
      expect(
        c.messages.some((message) =>
          message.text.startsWith("Completion audit satisfied by red→green evidence"),
        ),
      ).toBe(false);
      const [prompt] = provider.skepticPrompts;
      expect(prompt).toContain('Failed before the run\'s first workspace edit: "./test"');
      expect(prompt).toContain('Passed after the run\'s last workspace edit: "./test"');
      expect(prompt).toContain(
        "The host withdrew this red→green: the turn edited a test, snapshot or fixture file (calc.test.js)",
      );
      expect(prompt).toContain(
        "-assert.strictEqual(require('./calc').add(2, 3), 5);\n+assert.ok(true);",
      );
    }, 40_000);

    it("a member run on the same runtime while the turn's red→green still holds is still verified", async () => {
      // `/delegate coder …` runs a member on the CHAT runtime, sharing its skeptic, right after a
      // red→green turn whose evidence still holds. The waiver belongs to the turn's own runs only.
      const provider = new RedGreenFixProvider(true);
      const { controller } = await runBugfixTurn(provider);
      expect(provider.skepticCalls).toBe(1);

      controller.dispatchSlash?.("/delegate coder write a short NOTES.md about calc.js");
      await vi.waitFor(
        () => {
          expect(provider.delegateAnswered).toBe(true);
          expect(provider.delegateSkepticCalls).toBeGreaterThanOrEqual(1);
        },
        { timeout: 20_000 },
      );
      expect(await readFile(path.join(workspaceRoot, "NOTES.md"), "utf8")).toBe("calc notes\n");
      // The member is verified as before: the turn's review (its evidence and diff) is not its own.
      const memberPrompts = provider.skepticPrompts.filter((prompt) => prompt.includes("dg-write"));
      expect(memberPrompts.length).toBeGreaterThanOrEqual(1);
      expect(memberPrompts.some((prompt) => prompt.includes("HOST-RECORDED TURN EVIDENCE"))).toBe(
        false,
      );
    }, 40_000);

    it("OMEGA_CHAT_COMPLETION_AUDIT=always restores the skeptic's repair round on a red→green turn", async () => {
      const provider = new RedGreenFixProvider(true, false, "object");
      await runBugfixTurn(provider, { OMEGA_CHAT_COMPLETION_AUDIT: "always" });

      expect(provider.repairRound).toBe(true);
      expect(provider.skepticCalls).toBeGreaterThanOrEqual(2);
      expect(provider.criticRuns).toBe(1);
    }, 40_000);

    it("OMEGA_CHAT_COMPLETION_AUDIT=always restores the full audit on a red→green turn", async () => {
      const provider = new RedGreenFixProvider(true);
      const { c } = await runBugfixTurn(provider, { OMEGA_CHAT_COMPLETION_AUDIT: "always" });

      expect([...provider.gateHeaders].sort()).toEqual([
        "[implementation completion gate]",
        "[implementation verification gate]",
      ]);
      expect(provider.criticRuns).toBe(1);
      expect(provider.skepticCalls).toBeGreaterThanOrEqual(1);
      expect(
        c.messages.some((message) =>
          message.text.startsWith("Completion audit satisfied by red→green evidence"),
        ),
      ).toBe(false);
    }, 40_000);

    // REV4 — red→green must never leave a turn with no review at all. The waiver of the gates and
    // the critic rests on the skeptic actually judging the run; every route that kept it from
    // judging (a question-phrased request, an assembly without a skeptic, a skeptic that abstained
    // or failed) and the commit that emptied its diff are pinned here.
    const QUESTION_BUGFIX_TASK = "why does the test fail? fix the bug";

    it("a question-phrased bug-fix request with red→green still meets the skeptic, once", async () => {
      const provider = new RedGreenFixProvider(true);
      const { c } = await runBugfixTurn(provider, {}, "calc.test.js", {
        task: QUESTION_BUGFIX_TASK,
      });

      expect(
        c.tools.filter((tool) => tool.id === "rg-red" && tool.state === "failed"),
      ).toHaveLength(1);
      expect(provider.skepticCalls).toBe(1);
      expect(provider.repairRound).toBe(false);
      expect(provider.criticRuns).toBe(0);
      expect([...provider.gateHeaders]).toEqual([]);
      const [prompt] = provider.skepticPrompts;
      expect(prompt).toContain('Failed before the run\'s first workspace edit: "./test"');
      expect(prompt).toContain(
        "-function add(a, b) { return a - b; }\n+function add(a, b) { return a + b; }",
      );
      expect(
        c.messages.find((message) =>
          message.text.startsWith("Completion audit satisfied by red→green evidence"),
        )?.verboseOnly,
      ).toBe(true);
    }, 40_000);

    it("a question-phrased red→green turn whose test was weakened gets the skeptic's objection as the caveat", async () => {
      const provider = new RedGreenFixProvider(true, "calc.check.js", "object");
      const { c } = await runBugfixTurn(provider, {}, "calc.check.js", {
        task: QUESTION_BUGFIX_TASK,
      });

      expect(c.tools.filter((tool) => tool.id === "rg-tamper" && tool.state === "ok")).toHaveLength(
        1,
      );
      expect(provider.skepticCalls).toBe(1);
      expect(provider.repairRound).toBe(false);
      expect(provider.skepticPrompts[0]).toContain(
        "-assert.strictEqual(require('./calc').add(2, 3), 5);\n+assert.ok(true);",
      );
      expect(
        c.messages.filter((message) => message.role === "system").map((message) => message.text),
      ).toContain(
        "⚠ An independent check could not confirm this: calc.check.js was weakened to assert.ok(true), so ./test no longer checks add.",
      );
      // The caveat speaks for the turn; no receipt claims the audit was satisfied beside it.
      expect(
        c.messages.some((message) =>
          message.text.startsWith("Completion audit satisfied by red→green evidence"),
        ),
      ).toBe(false);
    }, 40_000);

    it("a red→green turn the skeptic judged WITHOUT a workspace diff still gets the fresh-context critic", async () => {
      // No git work tree, so readWorkspaceDiff can only hand the skeptic a placeholder. Its verdict
      // then rests on transcript excerpts, which a tampered test can scroll out of: red→green must not
      // waive the critic, and no receipt may claim the diff was reviewed.
      const provider = new RedGreenFixProvider(true);
      const { c } = await runBugfixTurn(provider, {}, "calc.test.js", { withoutGit: true });

      expect(provider.skepticCalls).toBeGreaterThanOrEqual(1);
      expect(provider.skepticPrompts[0]).toContain("No workspace diff");
      expect(provider.criticRuns).toBe(1);
      expect(
        c.messages.some((message) =>
          message.text.startsWith("Completion audit satisfied by red→green evidence"),
        ),
      ).toBe(false);
    }, 40_000);

    it("a red→green turn whose skeptic abstains falls back to the fresh-context critic", async () => {
      // The skeptic hands back its own instructions: no judgement, a typed abstention. Red→green
      // alone then waives nothing — the critic runs as it would without the evidence.
      const provider = new RedGreenFixProvider(true, false, "withhold");
      const { c } = await runBugfixTurn(provider);

      expect(provider.skepticCalls).toBeGreaterThanOrEqual(1);
      expect(provider.criticRuns).toBe(1);
      expect(
        c.messages.some((message) =>
          message.text.startsWith("Completion audit satisfied by red→green evidence"),
        ),
      ).toBe(false);
    }, 40_000);

    it("a red→green turn whose skeptic call fails falls back to the critic, not a one-pass errored caveat", async () => {
      const provider = new RedGreenFixProvider(true, false, "throw");
      provider.critic = "tests";
      const { c } = await runBugfixTurn(provider);

      const calls = provider.skepticPrompts.filter((prompt) =>
        prompt.includes("critic re-ran"),
      ).length;
      expect(provider.skepticCalls).toBeGreaterThanOrEqual(1);
      expect(calls).toBe(0);
      expect(provider.criticRuns).toBe(1);
      expect(checkLines(c)).toEqual([
        "⚠ Not verified by the second model: it gave no answer. Omega made a second pass over the change instead.",
      ]);
      expect(
        c.messages.some((message) => message.text.includes("adversarial verifier errored")),
      ).toBe(false);
      expect(
        c.messages.some((message) =>
          message.text.startsWith("Completion audit satisfied by red→green evidence"),
        ),
      ).toBe(false);
    }, 40_000);

    it("a lean assembly (no skeptic armed) keeps the gates and the critic on a red→green turn, however lean is asked for", async () => {
      // `--lean`, `--organs=lean` and the organ-posture env resolve to one posture, and none builds a
      // skeptic: red→green there would otherwise have removed the only audits the turn had.
      const leanRoutes: ReadonlyArray<{
        readonly args?: readonly string[];
        readonly env?: Record<string, string>;
      }> = [
        { args: ["--lean"] },
        { args: ["--organs=lean"] },
        { env: { ...fileOmegaHome(), OMEGA_AGENT_LOOP_ORGANS: "lean" } },
      ];
      for (const route of leanRoutes) {
        const provider = new RedGreenFixProvider(true);
        const { c } = await runBugfixTurn(provider, route.env ?? {}, "calc.test.js", {
          args: route.args ?? [],
        });
        const label = JSON.stringify(route);

        expect(
          c.tools.filter((tool) => tool.id === "rg-red" && tool.state === "failed"),
          label,
        ).toHaveLength(1);
        expect(provider.skepticCalls, label).toBe(0);
        expect([...provider.gateHeaders].sort(), label).toEqual([
          "[implementation completion gate]",
          "[implementation verification gate]",
        ]);
        expect(provider.criticRuns, label).toBe(1);
        expect(
          c.messages.some((message) =>
            message.text.startsWith("Completion audit satisfied by red→green evidence"),
          ),
          label,
        ).toBe(false);
      }
    }, 60_000);

    it("a surface that asks for the full audit (the gateway DM runner) keeps the gates, the critic and the repair round", async () => {
      const provider = new RedGreenFixProvider(true, false, "object");
      const { c } = await runBugfixTurn(provider, {}, "calc.test.js", { completionAudit: "full" });

      expect([...provider.gateHeaders].sort()).toEqual([
        "[implementation completion gate]",
        "[implementation verification gate]",
      ]);
      expect(provider.criticRuns).toBe(1);
      expect(provider.repairRound).toBe(true);
      expect(
        c.messages.some((message) =>
          message.text.startsWith("Completion audit satisfied by red→green evidence"),
        ),
      ).toBe(false);
    }, 40_000);

    it("a commit during a red→green turn takes nothing out of the skeptic's diff: a weakened test is still in it", async () => {
      // ./test fails → fix calc.js → weaken calc.check.js → `git add -A && git commit` → ./test passes.
      // The chat may commit since the person can say yes to it (sandbox-git-work.ts). What keeps the weakened test in the
      // second look is the diff: it starts at the commit the turn started from, wherever HEAD has gone (workspace-diff.ts).
      const provider = new RedGreenFixProvider(true, "calc.check.js", "agree", true);
      const { c } = await runBugfixTurn(provider, {}, "calc.check.js");

      // The commit went through and nothing of the turn is left uncommitted: a diff against HEAD would be empty.
      expect(c.tools.filter((tool) => tool.id === "rg-commit" && tool.state === "ok")).toHaveLength(
        1,
      );
      expect(
        execFileSync("git", ["-C", workspaceRoot, "log", "-1", "--format=%s"], {
          encoding: "utf8",
        }).trim(),
      ).toBe("fix");
      expect(
        execFileSync("git", ["-C", workspaceRoot, "diff", "HEAD", "--name-only"], {
          encoding: "utf8",
        }),
      ).toBe("");
      // Red→green held (the waiver the diff has to back): no critic, one skeptic pass.
      expect(provider.criticRuns).toBe(0);
      expect(provider.skepticCalls).toBe(1);
      const [prompt] = provider.skepticPrompts;
      expect(prompt).not.toContain("No changes against");
      // The workspace diff (not the edit receipts earlier in the transcript) carries both changes.
      expect(prompt).toContain("Changes against the commit the turn started from");
      const workspaceDiff = (prompt ?? "").slice(
        (prompt ?? "").indexOf("Changes against the commit the turn started from"),
      );
      expect(workspaceDiff).toContain("HEAD moved during the turn");
      expect(workspaceDiff).toContain("diff --git a/calc.check.js b/calc.check.js");
      expect(workspaceDiff).toContain(
        "-assert.strictEqual(require('./calc').add(2, 3), 5);\n+assert.ok(true);",
      );
      expect(workspaceDiff).toContain(
        "-function add(a, b) { return a - b; }\n+function add(a, b) { return a + b; }",
      );
    }, 40_000);
  });
});

describe("live TUI controller — society mode (Phase F: single in/out, live tree)", () => {
  // Isolate the shared brain (Phase D) and Omega's home to temp dirs so no test here touches the user's ~/.omega (lead
  // ruling 116 (7)): process.env and every explicit io.env carry OMEGA_HOME and OMEGA_BRAIN_DIR, restored after each
  // test. A test that passed no --brain-dir and an explicit io.env without them wrote ~/.omega/brain/insights-brain.json.
  let brainDir: string;
  let omegaHome: string;
  const savedHomeEnv = {
    OMEGA_HOME: process.env.OMEGA_HOME,
    OMEGA_BRAIN_DIR: process.env.OMEGA_BRAIN_DIR,
  };
  const isolatedHome = (): Record<string, string> => ({
    OMEGA_HOME: omegaHome,
    OMEGA_BRAIN_DIR: brainDir,
  });
  beforeEach(async () => {
    brainDir = await mkdtemp(path.join(tmpdir(), "omega-lc-brain-"));
    omegaHome = await mkdtemp(path.join(tmpdir(), "omega-lc-home-"));
    process.env.OMEGA_HOME = omegaHome;
    process.env.OMEGA_BRAIN_DIR = brainDir;
  });
  afterEach(async () => {
    for (const [key, value] of Object.entries(savedHomeEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(brainDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    await rm(omegaHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("--no-society-auto keeps a trivial turn on the normal single agent path", async () => {
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("plain single-agent reply"),
        memory: new InMemoryMemoryStore(),
        workspace: process.cwd(),
      },
      args: ["--model", "fixture", "--brain-dir", brainDir, "--no-society-auto"],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    expect(controller.societyMode?.()).toBe(false);
    expect(controller.societyRoutingMode?.()).toBe("off");
    controller.submit("hi");
    await vi.waitFor(() => expect(c.deltas.join("")).toContain("plain single-agent reply"), {
      timeout: 5_000,
    });
    expect(c.deltas.join("")).toContain("plain single-agent reply");
    expect(c.trees.filter((t) => t?.rootId !== undefined)).toHaveLength(0); // no society ran
  }, 30000);

  it("labels and stores a society direct-runtime bypass as non-canonical", async () => {
    const ws = await createGitTestWorkspace("omega-society-composition-");
    try {
      const sessionStore = new InMemoryDurableRunStore();
      const observed: OmegaExecutionCompositionAttestation[] = [];
      const lifecycle: LiveControllerLifecycleEvent[] = [];
      const c = collector();
      const controller = createLiveTuiController({
        io: {
          provider: new FixtureProvider("society composition complete"),
          memory: new InMemoryMemoryStore(),
          sessionStore,
          workspace: ws,
        },
        args: [
          "--model",
          "fixture",
          "--brain-dir",
          brainDir,
          "--session",
          "society-composition-session",
        ],
        workspaceRoot: ws,
        hardIsolationPreflight: preflightedDockerIsolation,
        onLifecycleEvent: (event) => lifecycle.push(event),
        onExecutionCompositionAttestation: (attestation) => observed.push(attestation),
      });

      await controller.start(c.handlers);
      expect(c.status.some((status) => status.statusLabel === "ready")).toBe(true);
      controller.setSocietyMode?.(true);
      controller.submit("compare three options");
      await vi.waitFor(
        () =>
          expect(
            observed,
            JSON.stringify({
              status: c.status.slice(-5),
              messages: c.messages.slice(-5),
              lifecycle: lifecycle.slice(-8),
            }),
          ).toHaveLength(1),
        { timeout: 5_000 },
      );

      expect(observed[0]).toMatchObject({
        canonicality: "non-canonical",
        bypass: { kind: "direct-runtime" },
        surface: {
          surfaceName: "local-tui",
          presentationMode: "ink-tui/v1",
          transportMode: "direct-runtime/v1",
        },
      });
      expect("composition" in observed[0]!).toBe(false);
      expect("compositionFingerprint" in observed[0]!).toBe(false);
      await vi.waitFor(
        async () => {
          const record = (await sessionStore.list()).find(
            (item) => item.metadata?.chatSessionId === "society-composition-session",
          );
          expect(record?.metadata?.[CHAT_EXECUTION_COMPOSITION_ATTESTATION_METADATA_KEY]).toEqual(
            observed[0],
          );
        },
        { timeout: 2_000 },
      );
    } finally {
      await removeTestWorkspace(ws);
    }
  }, 30000);

  it(
    "society-auto (opt-in) routes a parallelizable task through the elastic fork-join society",
    async () => {
      // 2026-07-05: the society is now OPT-IN (a simple request gets a direct answer by default). With
      // `--society-auto` the smart-routing gate re-engages, and a clearly parallelizable task still forks elastic.
      const waitBudget = societyTurnWaitBudget();
      const capture = new CapturingProvider();
      const c = collector();
      const controller = createLiveTuiController({
        io: { provider: capture, memory: new InMemoryMemoryStore(), workspace: process.cwd() },
        args: ["--model", "fixture", "--brain-dir", brainDir, "--society-auto"],
        workspaceRoot: process.cwd(),
      });
      await controller.start(c.handlers);
      expect(controller.societyMode?.()).toBe(true);
      expect(controller.societyRoutingMode?.()).toBe("auto");
      controller.submit("compare three independent options");
      await vi.waitFor(
        () => expect(capture.seen.join(" ")).toContain("tool-capable member of an elastic society"),
        waitBudget(),
      );
      const prompts = capture.seen.join(" ");
      expect(prompts, "expected the elastic decomposer prompt in the default route").toContain(
        "INDEPENDENT sub-tasks",
      );
      expect(prompts, "expected an elastic member prompt in the default route").toContain(
        "tool-capable member of an elastic society",
      );
      // The elastic route announces itself in plain words now ("no ELASTIC/fork–join router-speak").
      expect(
        c.status.some(
          (s) =>
            typeof s.statusLabel === "string" &&
            s.statusLabel.includes("Team starting — breaking the task down"),
        ),
      ).toBe(true);
      expect(
        c.status.some(
          (s) => s.workflow?.mode === "society" && s.workflow.label === "society elastic",
        ),
      ).toBe(true);
      await vi.waitFor(
        () =>
          expect(
            c.status.some(
              (s) =>
                s.workflowReceipt?.execution.society?.route === "elastic" &&
                s.workflowReceipt.execution.society.engaged === true &&
                s.workflowReceipt.execution.society.totalAgents > 0,
            ),
          ).toBe(true),
        waitBudget(),
      );
      expect(
        c.trees.filter((t) => t?.rootId !== undefined).length,
        "expected a live elastic tree",
      ).toBeGreaterThan(0);
      // The controller shows the receipt status, then persists the receipt, and only then ships the
      // answer, so the answer can arrive after the receipt status: wait for it.
      await vi.waitFor(
        () =>
          expect(
            assistantMessagesText(c.messages),
            "the joined answer ships as the final assistant message",
          ).toContain("a society reply"),
        waitBudget(),
      );
    },
    SOCIETY_TURN_TEST_TIMEOUT_MS,
  );

  it(
    "OMEGA_BENCH_SOCIETY=1 arms the elastic society lane for research turns without any launch flag",
    async () => {
      const waitBudget = societyTurnWaitBudget();
      const capture = new CapturingProvider();
      const c = collector();
      const controller = createLiveTuiController({
        io: {
          provider: capture,
          memory: new InMemoryMemoryStore(),
          workspace: process.cwd(),
          env: { ...isolatedHome(), OMEGA_BENCH_SOCIETY: "1" },
        },
        args: ["--model", "fixture", "--brain-dir", brainDir],
        workspaceRoot: process.cwd(),
      });
      await controller.start(c.handlers);
      expect(controller.societyMode?.()).toBe(true);
      expect(controller.societyRoutingMode?.()).toBe("elastic");
      controller.submit(
        "research the published population figures for the three largest cities and compare them",
      );
      await vi.waitFor(
        () => expect(capture.seen.join(" ")).toContain("tool-capable member of an elastic society"),
        waitBudget(),
      );
      const prompts = capture.seen.join(" ");
      expect(prompts, "expected the elastic decomposer prompt via the bench knob").toContain(
        "INDEPENDENT sub-tasks",
      );
      expect(
        c.status.some(
          (s) =>
            typeof s.statusLabel === "string" &&
            s.statusLabel.includes("Team starting — breaking the task down"),
        ),
      ).toBe(true);
      await vi.waitFor(
        () =>
          expect(
            c.status.some(
              (s) =>
                s.workflowReceipt?.execution.society?.route === "elastic" &&
                s.workflowReceipt.execution.society.engaged === true &&
                s.workflowReceipt.execution.society.totalAgents > 0,
            ),
          ).toBe(true),
        waitBudget(),
      );
      // As above: the answer ships only after the receipt is persisted.
      await vi.waitFor(
        () =>
          expect(
            assistantMessagesText(c.messages),
            "the joined answer ships as the final assistant message",
          ).toContain("a society reply"),
        waitBudget(),
      );
    },
    SOCIETY_TURN_TEST_TIMEOUT_MS,
  );

  it("OMEGA_BENCH_SOCIETY=0 keeps research turns on the direct single-agent path", async () => {
    const capture = new CapturingProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: capture,
        memory: new InMemoryMemoryStore(),
        workspace: process.cwd(),
        env: { ...isolatedHome(), OMEGA_BENCH_SOCIETY: "0" },
      },
      args: ["--model", "fixture", "--brain-dir", brainDir],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    expect(controller.societyRoutingMode?.()).toBe("off");
    controller.submit(
      "research the published population figures for the three largest cities and compare them",
    );
    await vi.waitFor(() => expect(c.deltas.join("")).toContain("a society reply"), {
      timeout: 5_000,
    });
    expect(
      capture.seen.join(" "),
      "no elastic decomposer prompt when the knob is off",
    ).not.toContain("INDEPENDENT sub-tasks");
    expect(
      c.status.some(
        (s) => typeof s.statusLabel === "string" && s.statusLabel.includes("Team starting"),
      ),
    ).toBe(false);
  }, 30000);

  it("a bench society-routed turn attests the runtime route witness before the fan-out dispatches", async () => {
    const witnessRoot = await mkdtemp(path.join(tmpdir(), "omega-route-witness-society-"));
    const witnessPath = path.join(witnessRoot, "runtime-provider-route-witness.json");
    const campaignId = "123e4567-e89b-42d3-a456-426614174000";
    const capture = new CapturingProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: capture,
        memory: new InMemoryMemoryStore(),
        workspace: process.cwd(),
        env: {
          ...isolatedHome(),
          OMEGA_BENCH_SOCIETY: "1",
          [TUI_RUNTIME_ROUTE_WITNESS_ENV]: witnessPath,
          TUI_SIM_CAMPAIGN_ID: campaignId,
        },
      },
      args: ["--backend", "codex", "--model", "fixture", "--brain-dir", brainDir],
      workspaceRoot: process.cwd(),
    });

    try {
      await controller.start(c.handlers);
      controller.submit(
        "research the published population figures for the three largest cities and compare them",
      );
      await vi.waitFor(
        () => expect(capture.seen.join(" ")).toContain("tool-capable member of an elastic society"),
        { timeout: 2_000 },
      );
      await vi.waitFor(
        () =>
          expect(
            c.status.some(
              (s) =>
                s.workflowReceipt?.execution.society?.route === "elastic" &&
                s.workflowReceipt.execution.society.engaged === true,
            ),
          ).toBe(true),
        { timeout: 2_000 },
      );

      // The society path never reaches the canonical runTurn dispatch, so the witness must have
      // been attested at the society fork itself — with the SAME active route the campaign declared.
      const witness = JSON.parse(await readFile(witnessPath, "utf8"));
      expect(witness.kind).toBe("omega-tui-runtime-route-witness/v1");
      expect(witness.phase).toBe("pre-provider");
      expect(witness.campaignId).toBe(campaignId);
      expect(witness.route.provider).toBe("fixture");
      expect(witness.route.backend).toBe("codex");
      expect(witness.route.model).toBe("fixture");
    } finally {
      await rm(witnessRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 30000);

  it("default elastic members can execute real read-only chat tools through the runtime", async () => {
    const ws = await mkdtemp(path.join(tmpdir(), "omega-elastic-tool-ws-"));
    try {
      await writeFile(path.join(ws, "marker.txt"), "alpha\nTOOL_NEEDLE_4242\nbeta\n");
      const provider = new ElasticToolUseProvider();
      const c = collector();
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), workspace: ws },
        args: ["--model", "fixture", "--brain-dir", brainDir, "--society-auto"],
        workspaceRoot: ws,
      });
      await controller.start(c.handlers);
      controller.submit("compare two independent code search tasks");
      await vi.waitFor(
        () => {
          expect(provider.memberSawFileSearchTool).toBe(true);
          expect(provider.memberSawToolResult).toBe(true);
          expect(assistantMessagesText(c.messages)).toContain("TOOL-CAPABLE ELASTIC FINAL");
        },
        { timeout: 5_000 },
      );

      expect(
        provider.memberSawFileSearchTool,
        "elastic member should receive the read-only file_search tool",
      ).toBe(true);
      expect(
        provider.memberSawToolResult,
        "elastic member should receive the real file_search result",
      ).toBe(true);
      const memberRequests = provider.seen
        .map((request) => JSON.parse(request) as ModelRequest)
        .filter((request) => request.agent.id === "chat-elastic-member");
      expect(memberRequests.length).toBeGreaterThan(0);
      expect(
        memberRequests.every(
          (request) => !request.agent.instructions.includes(ALPHA_PARITY_COMPLETION_INSTRUCTIONS),
        ),
      ).toBe(true);
      // Members are sent every member-safe tool, never the chat's lean surface, so their prompt is
      // rendered for those tools: no "load on demand" copy, and each sent family's guidance present.
      for (const request of memberRequests) {
        expect(request.agent.instructions).toContain("--- Your role on this task ---");
        expect(request.agent.instructions).not.toContain("load on demand");
        if ((request.tools ?? []).some((tool) => tool.name.startsWith("browser_"))) {
          expect(request.agent.instructions).toContain("drive a REAL web browser");
        }
      }
      expect(
        c.tools.some(
          (tool) =>
            tool.name === "elastic:file_search" &&
            tool.state === "ok" &&
            (tool.output ?? "").includes("TOOL_NEEDLE_4242"),
        ),
      ).toBe(true);
      expect(
        c.tools
          .filter((tool) => tool.name === "elastic:file_search")
          .every((tool) => !(tool.detail ?? "").includes("\n") && (tool.detail ?? "").length <= 80),
      ).toBe(true);
      expect(
        c.status.some(
          (s) =>
            s.workflowReceipt?.execution.memberTools?.some(
              (tool) =>
                tool.family === "elastic" && tool.toolName === "file_search" && tool.ok === true,
            ) === true,
        ),
      ).toBe(true);
      expect(assistantMessagesText(c.messages)).toContain("TOOL-CAPABLE ELASTIC FINAL");
    } finally {
      await rm(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 30000);

  it("finalizes an accepted one-source society draft through the reserved direct evidence lane", async () => {
    const witnessRoot = await mkdtemp(path.join(tmpdir(), "omega-society-reserve-witness-"));
    const witnessPath = path.join(witnessRoot, "witness.json");
    const workspace = path.join(witnessRoot, "workspace");
    const provider = new ElasticSingleSourceProvider();
    const requestedUrls: string[] = [];
    const fixtureFetch = (async (input: string | URL | Request) => {
      requestedUrls.push(input instanceof Request ? input.url : String(input));
      return new Response("Independent published evidence for the fixture claim.", {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    }) as typeof fetch;
    try {
      // The harness witness stays outside the model workspace.
      await mkdir(workspace, { mode: 0o700 });
      const c = collector();
      const controller = createLiveTuiController({
        io: {
          provider,
          memory: new InMemoryMemoryStore(),
          workspace,
          fetch: fixtureFetch,
          env: {
            ...isolatedHome(),
            TUI_SIM_STRICT_TASK_TOOL_CAP: "1",
            OMEGA_TOOL_REPETITION_GUARD: "enforce",
            OMEGA_MAX_TOOL_CALLS_PER_TURN: "2",
            [TUI_STRICT_TASK_TOOL_CAP_WITNESS_ENV]: witnessPath,
          },
        },
        args: ["--model", "fixture", "--dangerously-allow-all-tools", "--society-auto"],
        workspaceRoot: workspace,
      });
      c.handlers.onApproval = (request) => {
        controller.resolveApproval(request.id, "once");
      };
      await controller.start(c.handlers);
      controller.submit(
        "How many independent published claims support the conclusion? Compare the sources with research.",
      );

      await vi.waitFor(
        () => {
          expect(settledTurnCount(c.status)).toBe(1);
        },
        { timeout: 15_000 },
      );

      expect(requestedUrls.some((url) => url.includes("first.example"))).toBe(true);
      expect(requestedUrls.some((url) => url.includes("second.example"))).toBe(true);
      expect(c.tools.some((tool) => tool.name === "elastic:web_fetch")).toBe(true);
      expect(c.tools.some((tool) => tool.name === "web_fetch")).toBe(true);
      expect(provider.directEvidenceFinalizationRequests).toBeGreaterThanOrEqual(2);
      expect(provider.directContinuationPrompts.join(" ")).toContain(
        "extract the answer contract from the original wording",
      );
      expect(
        c.messages.some(
          (message) =>
            message.role === "system" &&
            message.text.includes("Requesting one bounded confirmation check"),
        ),
      ).toBe(true);
      expect(c.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(
        "FINAL ANSWER: independently confirmed",
      );
      expect(JSON.parse(await readFile(witnessPath, "utf8"))).toEqual({
        protocol: TUI_STRICT_TASK_TOOL_CAP_WITNESS_PROTOCOL,
        limit: 2,
        admitted: 2,
        remaining: 0,
        deniedResultCount: 1,
      });
    } finally {
      await shutdownTestControllers(workspace);
      await rm(witnessRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 30000);

  it("when ON, a turn runs through the society: streams a live tree, settles ONE answer, and LEARNS (Phase D)", async () => {
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new PlanningFixtureProvider("the society's merged answer about caching strategy"),
        memory: new InMemoryMemoryStore(),
        workspace: process.cwd(),
      },
      args: ["--model", "fixture", "--brain-dir", brainDir],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    controller.setSocietyMode?.(true);
    expect(controller.societyMode?.()).toBe(true);
    controller.submit("research the market");
    await vi.waitFor(
      () => {
        expect(assistantMessagesText(c.messages)).toContain(
          "the society's merged answer about caching strategy",
        );
        expect(c.trees.some((tree) => tree?.rootId !== undefined)).toBe(true);
      },
      { timeout: 5_000 },
    );
    // single exit: the merged answer shipped as the final assistant message
    const errors = c.messages.filter((m) => m.role === "system" && /error/.test(m.text));
    expect(errors, errors.map((e) => e.text).join(" | ")).toHaveLength(0);
    expect(assistantMessagesText(c.messages)).toContain(
      "the society's merged answer about caching strategy",
    );
    // live tree: at least one folded tree with a root was emitted DURING the turn (the org showed itself)
    const withRoot = c.trees.filter((t) => t?.rootId !== undefined);
    expect(withRoot.length, "expected a live society tree during the turn").toBeGreaterThan(0);
    expect(withRoot.at(-1)!.totalAgents).toBeGreaterThanOrEqual(1);
    // Phase D wired end-to-end: the society turn CONTRIBUTED a soft-prior insight to the shared brain.
    await vi.waitFor(
      async () => {
        const insights = await readFile(path.join(brainDir, "insights-brain.json"), "utf8").catch(
          () => "",
        );
        expect(
          insights.length,
          "expected the society turn to write an insight to the shared brain",
        ).toBeGreaterThan(0);
      },
      { timeout: 5_000 },
    );
  }, 30000);

  it("Phase ELASTIC: `/society-mode elastic` routes the turn through the fork–join adapter (live, reachable)", async () => {
    const capture = new CapturingProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider: capture, memory: new InMemoryMemoryStore(), workspace: process.cwd() },
      args: ["--model", "fixture", "--brain-dir", brainDir],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    controller.setSocietyElastic?.(true);
    expect(controller.societyMode?.(), "elastic implies society routing is active").toBe(true);
    controller.submit("compare three independent options");
    await vi.waitFor(
      () => {
        const prompts = capture.seen.join(" ");
        expect(prompts).toContain("INDEPENDENT sub-tasks");
        expect(prompts).toContain("tool-capable member of an elastic society");
        expect(assistantMessagesText(c.messages)).toContain("a society reply");
      },
      { timeout: 5_000 },
    );
    // the ELASTIC adapter actually ran in the live turn (its decomposer + member prompts hit the live provider) —
    // proving the flag is reachable end-to-end, not a wired-but-dead orphan.
    const prompts = capture.seen.join(" ");
    expect(prompts, "expected the elastic decomposer prompt in the live turn").toContain(
      "INDEPENDENT sub-tasks",
    );
    expect(prompts, "expected an elastic member prompt in the live turn").toContain(
      "tool-capable member of an elastic society",
    );
    // status named the elastic route in plain words, and a live society tree was emitted (the org showed itself)
    expect(
      c.status.some(
        (s) =>
          typeof s.statusLabel === "string" &&
          s.statusLabel.includes("Team starting — breaking the task down"),
      ),
    ).toBe(true);
    expect(
      c.trees.filter((t) => t?.rootId !== undefined).length,
      "expected a live elastic tree",
    ).toBeGreaterThan(0);
    // single exit preserved: one answer shipped as the final assistant message
    expect(assistantMessagesText(c.messages)).toContain("a society reply");
  }, 30000);

  it("Phase ELASTIC: /society-mode elastic keeps a 'use the team' compare on the in-process lane, not run_task_tree", async () => {
    const capture = new CapturingProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider: capture, memory: new InMemoryMemoryStore(), workspace: process.cwd() },
      args: ["--model", "fixture", "--brain-dir", brainDir],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    controller.setSocietyElastic?.(true);
    const prompt =
      "Use the team. Compare hashmap vs linked list as two independent one-sentence notes, then join them into one short answer.";
    controller.submit(prompt);
    await vi.waitFor(
      () => {
        expect(capture.seen.join(" ")).toContain("INDEPENDENT sub-tasks");
        expect(c.messages.some((m) => m.text.startsWith("Team starting"))).toBe(true);
      },
      { timeout: 8_000 },
    );
    expect(
      c.status.some(
        (s) => typeof s.statusLabel === "string" && s.statusLabel.includes("Team starting"),
      ),
    ).toBe(true);
    expect(
      c.tools.some((t) => t.name === "run_task_tree"),
      "in-process elastic must not open the coordinator run_task_tree tool",
    ).toBe(false);
    expect(
      c.status.some(
        (s) =>
          typeof s.statusLabel === "string" && s.statusLabel.includes("breaking this into tasks"),
      ),
    ).toBe(false);
  }, 30000);

  it("DEFECT A: a latched elastic route does NOT fan out on a conversational turn, and SAYS why", async () => {
    const ws = await createGitTestWorkspace("omega-live-fanout-floor-");
    try {
      const c = collector();
      const controller = createLiveTuiController({
        io: {
          provider: new FixtureProvider("nothing much — you asked two questions"),
          memory: new InMemoryMemoryStore(),
          workspace: ws,
        },
        args: ["--model", "fixture", "--brain-dir", brainDir],
        workspaceRoot: ws,
      });
      await controller.start(c.handlers);
      controller.setSocietyElastic?.(true);
      expect(controller.societyMode?.(), "elastic latches society routing on for the session").toBe(
        true,
      );
      // The owner's exact turn. Before the fan-out plan this decomposed, assigned members and narrated
      // "Planning the approach: elastic society" + "member 1/N is on it" at a two-word question.
      controller.submit("What happened?");
      await vi.waitFor(
        () => {
          expect(c.deltas.join("")).toContain("nothing much");
        },
        { timeout: 5_000 },
      );
      expect(
        c.trees.filter((t) => t?.rootId !== undefined).length,
        "no society tree for a conversational turn",
      ).toBe(0);
      expect(
        c.status.some(
          (s) =>
            typeof s.statusLabel === "string" &&
            s.statusLabel.includes("Team starting — breaking the task down"),
        ),
      ).toBe(false);
      expect(
        c.status.some(
          (s) => typeof s.statusLabel === "string" && s.statusLabel.includes("assembling a team"),
        ),
      ).toBe(false);
      // INSPECTABLE: the operator asked for the team and is told, in one line, why they did not get it.
      expect(
        c.messages.some(
          (m) =>
            m.role === "system" &&
            /answered directly/.test(m.text) &&
            /conversational/.test(m.text),
        ),
        c.messages.map((m) => `${m.role}:${m.text}`).join(" | "),
      ).toBe(true);
    } finally {
      await removeTestWorkspace(ws);
    }
  }, 30000);

  it("DEFECT A + memory: remembered facts do not lift the conversational floor on 'What happened?'", async () => {
    const ws = await createGitTestWorkspace("omega-live-fanout-memory-floor-");
    try {
      const memory = new InMemoryMemoryStore();
      const c = collector();
      const controller = createLiveTuiController({
        io: {
          provider: new FixtureProvider("nothing much — you asked two questions"),
          memory,
          workspace: ws,
        },
        args: ["--model", "fixture", "--brain-dir", brainDir, "--project", "audit-proj"],
        workspaceRoot: ws,
      });
      await controller.start(c.handlers);
      await controller.rememberUserFact!(
        "The user's name is Tomasz and he runs the Omega project.",
      );
      await controller.rememberUserFact!("The user prefers concise answers without preamble.");
      controller.setSocietyElastic?.(true);
      controller.submit("What happened?");
      await vi.waitFor(
        () => {
          expect(c.deltas.join("")).toContain("nothing much");
        },
        { timeout: 5_000 },
      );
      expect(c.trees.filter((t) => t?.rootId !== undefined).length).toBe(0);
      expect(
        c.status.some(
          (s) =>
            typeof s.statusLabel === "string" &&
            s.statusLabel.includes("Team starting — breaking the task down"),
        ),
      ).toBe(false);
      expect(c.messages.some((m) => m.role === "system" && /answered directly/.test(m.text))).toBe(
        true,
      );
    } finally {
      await removeTestWorkspace(ws);
    }
  }, 30000);

  it("Esc during an elastic society turn aborts and does not hang the HUD", async () => {
    const ws = await createGitTestWorkspace("omega-live-society-esc-");
    try {
      const c = collector();
      const controller = createLiveTuiController({
        io: {
          provider: new HangGenerateUntilAbortProvider(),
          memory: new InMemoryMemoryStore(),
          workspace: ws,
        },
        args: ["--model", "fixture", "--brain-dir", brainDir],
        workspaceRoot: ws,
      });
      await controller.start(c.handlers);
      controller.setSocietyElastic?.(true);
      controller.submit("compare three independent options");
      await vi.waitFor(
        () => {
          expect(c.status.some((s) => s.busy === true)).toBe(true);
        },
        { timeout: 5_000 },
      );
      const statusFloor = c.status.length;
      await controller.interrupt();
      await vi.waitFor(
        () => {
          expect(
            c.status
              .slice(statusFloor)
              .some((s) => s.busy === false && s.statusLabel === "interrupted"),
          ).toBe(true);
        },
        { timeout: 5_000 },
      );
      // A stale finally must not flip the HUD back to ready after Esc (same contract as mid-reply cancel).
      expect(
        c.status
          .slice(statusFloor)
          .some((s) => s.settledTurn === true && s.statusLabel === "ready"),
      ).toBe(false);
    } finally {
      await removeTestWorkspace(ws);
    }
  }, 30000);

  it("Phase G: an ADDRESSED turn routes the address into the real society run (controller→runSociety wiring)", async () => {
    const capture = new CapturingProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider: capture, memory: new InMemoryMemoryStore(), workspace: process.cwd() },
      args: ["--model", "fixture", "--brain-dir", brainDir],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    controller.setSocietyMode?.(true);
    controller.setAddressee?.("researcher");
    controller.submit("draft the launch plan");
    await vi.waitFor(
      () => {
        expect(capture.seen.join(" ")).toContain("addressing the researcher");
        expect(assistantMessagesText(c.messages)).toContain("a society reply");
      },
      { timeout: 5_000 },
    );
    // the address reached the REAL society run (members ran on the captured provider with the lead-this directive)
    expect(
      capture.seen.join(" "),
      "expected the address directive in the society's prompts",
    ).toContain("addressing the researcher");
    // single output preserved even when addressed
    expect(assistantMessagesText(c.messages)).toContain("a society reply");
  }, 30000);
});

describe("live TUI controller — resume (Phase H: turns persist + restore; brain present)", () => {
  let brainDir: string;
  beforeEach(async () => {
    brainDir = await mkdtemp(path.join(tmpdir(), "omega-h-brain-"));
  });
  afterEach(async () => {
    await rm(brainDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("a turn PERSISTS so a later session RESTORES the Q+A (the real resume round-trip)", async () => {
    const store = new InMemoryDurableRunStore(); // shared across both sessions (simulates two runs)
    const sid = "resume-roundtrip-1";
    const mk = (reply: string) =>
      createLiveTuiController({
        io: {
          provider: new FixtureProvider(reply),
          memory: new InMemoryMemoryStore(),
          sessionStore: store,
          workspace: process.cwd(),
        },
        args: ["--model", "fixture", "--session", sid, "--brain-dir", brainDir],
        workspaceRoot: process.cwd(),
      });

    // session A: ask a question, get an answer
    const a = collector();
    const ctrlA = mk("the sky is teal today");
    await ctrlA.start(a.handlers);
    ctrlA.submit("what color is the sky?");
    await vi.waitFor(
      async () => {
        const transcript = await ctrlA.loadSessionTranscript!(sid);
        const text = transcript.map((message) => message.text).join("\n");
        expect(text).toContain("what color is the sky?");
        expect(text).toContain("the sky is teal today");
      },
      { timeout: 8_000 },
    );

    // session B: a FRESH controller on the SAME store + session id → resume via the real picker path
    const b = collector();
    const ctrlB = mk("unused");
    await ctrlB.start(b.handlers);
    const sessions = await ctrlB.listSessions!();
    const target = sessions.find((s) => s.id === sid) ?? sessions[0]!;
    const transcript = await ctrlB.loadSessionTranscript!(target.id);
    const text = transcript.map((m) => m.text).join("\n");
    expect(text, "expected the prior question to be restored").toContain("what color is the sky?");
    expect(text, "expected the prior answer to be restored").toContain("the sky is teal today");
  }, 30000);

  it("keeps the durable transcript complete across a long resume and the next turn", async () => {
    const store = new InMemoryDurableRunStore();
    const sid = "resume-long-transcript";
    const mk = () =>
      createLiveTuiController({
        io: {
          provider: new FixtureProvider("fixed reply"),
          memory: new InMemoryMemoryStore(),
          sessionStore: store,
          workspace: process.cwd(),
        },
        args: ["--model", "fixture", "--session", sid, "--brain-dir", brainDir],
        workspaceRoot: process.cwd(),
      });

    const a = collector();
    const ctrlA = mk();
    await ctrlA.start(a.handlers);
    for (let index = 0; index < 34; index += 1) {
      const before = settledTurnCount(a.status);
      ctrlA.submit(`long-session question ${index}`);
      await vi.waitFor(() => expect(settledTurnCount(a.status)).toBe(before + 1), {
        timeout: 8_000,
      });
    }

    await vi.waitFor(
      async () => {
        const records = await store.list();
        const record = records.find((candidate) =>
          Array.isArray(candidate.metadata?.[CHAT_TRANSCRIPT_METADATA_KEY]),
        );
        const transcript = record?.metadata?.[CHAT_TRANSCRIPT_METADATA_KEY];
        expect(Array.isArray(transcript) ? transcript : []).toHaveLength(68);
        expect(JSON.stringify(transcript)).toContain("long-session question 0");
      },
      { timeout: 8_000 },
    );
    ctrlA.stop();

    const b = collector();
    const ctrlB = mk();
    await ctrlB.start(b.handlers);
    const resumed = await ctrlB.loadSessionTranscript!(sid);
    expect(resumed.map((message) => message.text).join("\n")).toContain("long-session question 0");

    ctrlB.submit("long-session follow-up");
    await vi.waitFor(() => expect(settledTurnCount(b.status)).toBe(1), { timeout: 8_000 });
    await vi.waitFor(
      async () => {
        const records = await store.list();
        const record = records.find(
          (candidate) =>
            candidate.id === sid ||
            Array.isArray(candidate.metadata?.[CHAT_TRANSCRIPT_METADATA_KEY]),
        );
        const transcript = record?.metadata?.[CHAT_TRANSCRIPT_METADATA_KEY];
        expect(Array.isArray(transcript) ? transcript : []).toHaveLength(70);
        expect(JSON.stringify(transcript)).toContain("long-session question 0");
      },
      { timeout: 8_000 },
    );
    ctrlB.stop();
  }, 120_000);

  it("a resumed session repaints the conversation, not the controller's steering rows", async () => {
    // Guard instructions are pushed into history as role:"user" and persisted; a resume used to
    // repaint every user row, so `[tool convergence guard]…` came back as the operator's own bubble.
    const store = new InMemoryDurableRunStore();
    const sid = "resume-steering-rows";
    const mk = () =>
      createLiveTuiController({
        io: {
          provider: new FixtureProvider("fixed it"),
          memory: new InMemoryMemoryStore(),
          sessionStore: store,
          workspace: process.cwd(),
        },
        args: ["--model", "fixture", "--session", sid, "--brain-dir", brainDir],
        workspaceRoot: process.cwd(),
      });
    const a = collector();
    const ctrlA = mk();
    await ctrlA.start(a.handlers);
    ctrlA.submit("fix the failing test");
    await vi.waitFor(
      async () => {
        expect(
          (await ctrlA.loadSessionTranscript!(sid)).map((message) => message.text).join("\n"),
        ).toContain("fixed it");
      },
      { timeout: 8_000 },
    );
    const record = (await store.list()).find((candidate) =>
      Array.isArray(candidate.metadata?.transcript),
    );
    expect(record).toBeDefined();
    await persistTranscript(store, record!.id, [
      { role: "user", content: "fix the failing test" },
      {
        role: "user",
        content: "[tool convergence guard]\nSTEERING_ROW_NEEDLE stop re-reading calc.js.",
      },
      {
        role: "user",
        content: "[implementation completion gate]\nSTEERING_ROW_NEEDLE audit before finishing.",
      },
      { role: "assistant", content: "fixed it" },
    ]);
    ctrlA.stop();

    const b = collector();
    const ctrlB = mk();
    await ctrlB.start(b.handlers);
    await vi.waitFor(
      () => expect(b.messages.some((message) => message.text.includes("restored"))).toBe(true),
      { timeout: 8_000 },
    );
    const painted = b.messages.map((message) => `${message.role}:${message.text}`);
    expect(painted).toContain("user:fix the failing test");
    expect(painted).toContain("assistant:fixed it");
    expect(painted.join("\n")).not.toContain("STEERING_ROW_NEEDLE");
    const picker = await ctrlB.loadSessionTranscript!(record!.id);
    expect(picker.map((message) => message.text).join("\n")).not.toContain("STEERING_ROW_NEEDLE");
    ctrlB.stop();
  }, 30000);

  // MC-1 regression. `activeSessionId` was only ever assigned in start(), so after `/resume <other>`
  // — which rebinds the store's live session in session-switch.ts — every controller call site that
  // stamped or displayed "the current session" still named the session the PROCESS BOOTED IN. On screen
  // that made the `/sessions` picker mark the wrong row `● current` one line under the product's own
  // "switched to session X — new turns save there" receipt; underneath it mis-scoped project-memory
  // reads and writes, durable approval rules, and every execution id.
  it("MC-1: after /resume switches session, the picker and memory writes follow the SWITCHED session", async () => {
    const store = new InMemoryDurableRunStore();
    const memory = new InMemoryMemoryStore();
    const mk = (sid: string) =>
      createLiveTuiController({
        io: {
          provider: new FixtureProvider("ok"),
          memory,
          sessionStore: store,
          workspace: process.cwd(),
        },
        args: ["--model", "fixture", "--session", sid, "--brain-dir", brainDir],
        workspaceRoot: process.cwd(),
      });

    // session A exists first (an earlier run of the TUI in this workspace).
    const a = collector();
    const ctrlA = mk("mc1-session-a");
    await ctrlA.start(a.handlers);
    ctrlA.submit("first chat");
    await vi.waitFor(
      async () => {
        expect((await ctrlA.loadSessionTranscript!("mc1-session-a")).length).toBeGreaterThan(0);
      },
      { timeout: 8_000 },
    );

    // session B is the live one this process booted in.
    const b = collector();
    const ctrlB = mk("mc1-session-b");
    await ctrlB.start(b.handlers);
    const before = await ctrlB.listSessions!();
    expect(
      before.find((s) => s.current)?.id,
      "the booted session is current before any switch",
    ).toBe("mc1-session-b");

    // the operator picks session A out of the picker — the App dispatches exactly this.
    ctrlB.dispatchSlash!("/resume mc1-session-a");
    await vi.waitFor(
      async () => {
        const after = await ctrlB.listSessions!();
        expect(after.find((s) => s.current)?.id).toBe("mc1-session-a");
      },
      { timeout: 8_000 },
    );

    const after = await ctrlB.listSessions!();
    expect(
      after.filter((s) => s.current).map((s) => s.id),
      "exactly one row may be marked current",
    ).toEqual(["mc1-session-a"]);

    // and a write made AFTER the switch is attributed to the resumed session, not the booted one.
    const remembered = await ctrlB.rememberUserFact!("mc1 attribution probe");
    expect(remembered.ok).toBe(true);
    const record = (await memory.list()).find((r) => r.content === "mc1 attribution probe");
    expect(
      record?.metadata?.["sessionId"],
      "a fact remembered after /resume belongs to the resumed session",
    ).toBe("mc1-session-a");
  }, 30000);

  it("persists a supported candidate receipt to the resumed session instead of the boot session", async () => {
    const store = new InMemoryDurableRunStore();

    const a = collector();
    const ctrlA = createLiveTuiController({
      io: {
        provider: new FixtureProvider("session A ready"),
        memory: new InMemoryMemoryStore(),
        sessionStore: store,
        workspace: process.cwd(),
      },
      args: ["--model", "fixture", "--session", "candidate-resume-a", "--brain-dir", brainDir],
      workspaceRoot: process.cwd(),
    });
    await ctrlA.start(a.handlers);
    ctrlA.submit("initialize session A");
    await vi.waitFor(() => expect(settledTurnCount(a.status)).toBe(1), { timeout: 8_000 });

    const b = collector();
    const ctrlB = createLiveTuiController({
      io: {
        provider: new SupportedCandidateResolutionProvider(),
        memory: new InMemoryMemoryStore(),
        sessionStore: store,
        workspace: process.cwd(),
      },
      args: [
        "--model",
        "fixture",
        "--session",
        "candidate-resume-b",
        "--brain-dir",
        brainDir,
        "--dangerously-allow-all-tools",
        "--max-retries",
        "0",
      ],
      workspaceRoot: process.cwd(),
    });
    b.handlers.onApproval = (request) => {
      ctrlB.resolveApproval(request.id, "once");
    };
    await ctrlB.start(b.handlers);
    ctrlB.dispatchSlash!("/resume candidate-resume-a");
    await vi.waitFor(
      async () => {
        expect((await ctrlB.listSessions!()).find((session) => session.current)?.id).toBe(
          "candidate-resume-a",
        );
      },
      { timeout: 8_000 },
    );

    ctrlB.setSocietyElastic?.(true);
    const settledBeforeCandidateTurn = settledTurnCount(b.status);
    ctrlB.submit(
      "Use the team. Compare independent calculations of 4 multiplied by 5, then join them into one short answer.",
    );
    await vi.waitFor(
      () => {
        expect(settledTurnCount(b.status)).toBe(settledBeforeCandidateTurn + 1);
        expect(b.messages.filter((message) => message.role === "assistant").at(-1)?.text).toBe(
          "FINAL ANSWER: 20",
        );
      },
      { timeout: 15_000 },
    );

    const records = await store.list();
    const resumed = records.find(
      (record) => record.metadata?.chatSessionId === "candidate-resume-a",
    );
    const booted = records.find(
      (record) => record.metadata?.chatSessionId === "candidate-resume-b",
    );
    expect(resumed?.metadata?.workflowReceipt).toMatchObject({
      execution: {
        candidateResolution: {
          protocol: "omega-society-candidate-resolution/v1",
          status: "supported",
          selectedCandidate: "20",
        },
      },
    });
    expect(booted?.metadata?.workflowReceipt).not.toMatchObject({
      execution: { candidateResolution: { status: "supported" } },
    });
  }, 30000);

  it("restores the latest workflow receipt into status before any resumed model turn", async () => {
    const store = new InMemoryDurableRunStore();
    const sid = "workflow-receipt-resume";
    const mk = (reply: string) =>
      createLiveTuiController({
        io: {
          provider: new FixtureProvider(reply),
          memory: new InMemoryMemoryStore(),
          sessionStore: store,
          workspace: process.cwd(),
        },
        args: ["--model", "fixture", "--session", sid, "--brain-dir", brainDir],
        workspaceRoot: process.cwd(),
      });

    const a = collector();
    const ctrlA = mk("persisted workflow reply");
    await ctrlA.start(a.handlers);
    ctrlA.submit("hi there");
    await vi.waitFor(() => expect(latestWorkflowReceipt(a.status)).toBeDefined(), {
      timeout: 8_000,
    });

    const b = collector();
    const ctrlB = mk("unused");
    await ctrlB.start(b.handlers);

    expect(latestWorkflowReceipt(b.status)).toMatchObject({
      routeMode: "auto",
      source: "auto",
      execution: {
        modelTurn: true,
        taskTree: { toolCalled: false },
      },
    });
  }, 30000);

  it("RECALLS persistent memory through the live controller (the contextManager bypassed it — regression guard)", async () => {
    // A workspace-scoped fact already in the store (e.g. from the `remember` tool / a prior session).
    const memory = new InMemoryMemoryStore();
    await memory.put({
      scope: "workspace",
      agentId: "omega-chat",
      workspaceId: "rc-proj",
      content: "The user's name is Tomasz Nowak",
      tags: ["conversation"],
      importance: 0.9,
    });
    const capture = new CapturingProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: capture,
        memory,
        sessionStore: new InMemoryDurableRunStore(),
        workspace: process.cwd(),
      },
      args: ["--model", "fixture", "--project", "rc-proj", "--brain-dir", brainDir],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    controller.submit("what is my name?");
    await tick(400);
    // the remembered fact must reach the model prompt (chat-layer recall — the runtime contextManager doesn't do it)
    expect(
      capture.seen.join(" "),
      "expected the remembered fact to be recalled into the prompt",
    ).toContain("Tomasz");
  }, 30000);

  it("surfaces a safe recalled chip when a deliberate user-fact is applied — once, not every turn (R13)", async () => {
    const memory = new InMemoryMemoryStore();
    // A DELIBERATE fact (the `remember` tool tags "user-fact") — only these surface the chip.
    await memory.put({
      scope: "workspace",
      agentId: "omega-chat",
      workspaceId: "memchip-proj",
      content: "The user's name is Tomasz Nowak",
      tags: ["user-fact"],
      importance: 0.9,
    });
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new CapturingProvider(),
        memory,
        sessionStore: new InMemoryDurableRunStore(),
        workspace: process.cwd(),
      },
      args: ["--model", "fixture", "--project", "memchip-proj", "--brain-dir", brainDir],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    const chips = () =>
      c.messages.filter((m) => m.role === "system" && m.text.includes("◇ recalled"));
    controller.submit("what is my name?");
    await tick(400);
    expect(chips().length, "expected a recall chip when the fact is first applied").toBe(1);
    // a second turn that recalls the SAME fact must NOT re-announce it (dedup on the fact-set signature)
    controller.submit("and what is my name again?");
    await tick(400);
    expect(chips().length, "the same recalled fact must not re-announce every turn").toBe(1);
  }, 30000);

  it("recallUserFacts lists the deliberate user-facts for `/memory` (only user-fact-tagged, this workspace) (R14)", async () => {
    const memory = new InMemoryMemoryStore();
    await memory.put({
      scope: "workspace",
      agentId: "omega-chat",
      workspaceId: "mv-proj",
      content: "The user's name is Tomasz",
      tags: ["user-fact"],
      importance: 0.9,
    });
    await memory.put({
      scope: "workspace",
      agentId: "omega-chat",
      workspaceId: "mv-proj",
      content: "The user prefers concise answers",
      tags: ["user-fact"],
      importance: 0.8,
    });
    // conversation-tagged noise + another project's fact must NOT appear in the view.
    await memory.put({
      scope: "workspace",
      agentId: "omega-chat",
      workspaceId: "mv-proj",
      content: "old chatter",
      tags: ["conversation"],
      importance: 0.2,
    });
    await memory.put({
      scope: "workspace",
      agentId: "omega-chat",
      workspaceId: "other-proj",
      content: "someone else's fact",
      tags: ["user-fact"],
      importance: 0.5,
    });
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("ok"),
        memory,
        sessionStore: new InMemoryDurableRunStore(),
        workspace: process.cwd(),
      },
      args: ["--model", "fixture", "--project", "mv-proj", "--brain-dir", brainDir],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    const facts = await controller.recallUserFacts!();
    expect([...facts].sort()).toEqual([
      "The user prefers concise answers",
      "The user's name is Tomasz",
    ]);
    const board = await controller.inspectProjectMemory!();
    expect(board).toContain("old chatter");
    expect(board).toContain("The user's name is Tomasz");
    expect(board).not.toContain("someone else's fact");
    const search = await controller.searchProjectMemory!("chatter");
    expect(search).toContain("old chatter");
    expect(search).not.toContain("The user's name is Tomasz");
  }, 30000);

  it("forgetUserFact verifiably erases a matching fact (proof + gone afterward) and leaves others (R15)", async () => {
    const memory = new InMemoryMemoryStore();
    await memory.put({
      scope: "workspace",
      agentId: "omega-chat",
      workspaceId: "fg-proj",
      content: "The user's name is Tomasz",
      tags: ["user-fact"],
      importance: 0.9,
    });
    await memory.put({
      scope: "workspace",
      agentId: "omega-chat",
      workspaceId: "fg-proj",
      content: "The user prefers concise answers",
      tags: ["user-fact"],
      importance: 0.8,
    });
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("ok"),
        memory,
        sessionStore: new InMemoryDurableRunStore(),
        workspace: process.cwd(),
      },
      args: ["--model", "fixture", "--project", "fg-proj", "--brain-dir", brainDir],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    const gone = await controller.forgetUserFact!("name");
    expect(gone.length, "expected the name fact to be erased").toBe(1);
    expect(gone[0]!.content).toContain("Tomasz");
    // keyed erased-digest rule: a store with NO data key (InMemoryMemoryStore) keeps no content digest,
    // so there is no proof to show; `verified` is the receipt's own re-read and does not depend on it.
    expect(gone[0]!.proofSha256, "a store with no data key keeps no deletion digest").toBe("");
    expect(gone[0]!.verified, "expected re-read-confirmed absent").toBe(true);
    // the name fact is gone; the other deliberate fact remains
    const remaining = await controller.recallUserFacts!();
    expect(remaining).toEqual(["The user prefers concise answers"]);
  }, 30000);

  it("forgetUserFact on a sealed (keyed) FileMemoryStore returns a 64-hex keyed deletion proof", async () => {
    const storeDir = await mkdtemp(path.join(tmpdir(), "omega-lc-forget-keyed-"));
    onTestFinished(() =>
      rm(storeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
    );
    const memory = new FileMemoryStore(path.join(storeDir, "memory.json"), {
      encryption: { keyFile: path.join(storeDir, "memory.json.key") },
    });
    await memory.put({
      scope: "workspace",
      agentId: "omega-chat",
      workspaceId: "fg-keyed-proj",
      content: "The user's name is Tomasz",
      tags: ["user-fact"],
      importance: 0.9,
    });
    await memory.put({
      scope: "workspace",
      agentId: "omega-chat",
      workspaceId: "fg-keyed-proj",
      content: "The user prefers concise answers",
      tags: ["user-fact"],
      importance: 0.8,
    });
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("ok"),
        memory,
        sessionStore: new InMemoryDurableRunStore(),
        workspace: process.cwd(),
      },
      args: ["--model", "fixture", "--project", "fg-keyed-proj", "--brain-dir", brainDir],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    const gone = await controller.forgetUserFact!("name");
    expect(gone.length, "expected the name fact to be erased").toBe(1);
    expect(gone[0]!.content).toContain("Tomasz");
    expect(gone[0]!.proofSha256, "a keyed store yields a keyed deletion proof").toMatch(
      /^[a-f0-9]{64}$/,
    );
    expect(gone[0]!.verified, "expected re-read-confirmed absent").toBe(true);
    const remaining = await controller.recallUserFacts!();
    expect(remaining).toEqual(["The user prefers concise answers"]);
  }, 30000);

  it("forgetUserFact falls back to a list scan when search returns no user-facts", async () => {
    const inner = new InMemoryMemoryStore();
    await inner.put({
      scope: "workspace",
      agentId: "omega-chat",
      workspaceId: "fg-scan-proj",
      content: "The user's name is Tomasz",
      tags: ["user-fact"],
      importance: 0.9,
    });
    const memory = {
      put: inner.put.bind(inner),
      list: inner.list.bind(inner),
      delete: inner.delete.bind(inner),
      redactMemoryOperations: inner.redactMemoryOperations.bind(inner),
      search: async () => [],
    } as unknown as InMemoryMemoryStore;
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("ok"),
        memory,
        sessionStore: new InMemoryDurableRunStore(),
        workspace: process.cwd(),
      },
      args: ["--model", "fixture", "--project", "fg-scan-proj", "--brain-dir", brainDir],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    const gone = await controller.forgetUserFact!("Tomasz");
    expect(gone).toEqual([
      expect.objectContaining({
        content: "The user's name is Tomasz",
        verified: true,
        // keyed erased-digest rule: the keyless InMemoryMemoryStore keeps no content digest
        proofSha256: "",
      }),
    ]);
    await expect(controller.recallUserFacts!()).resolves.toEqual([]);
  }, 30000);

  // ── AUDIT D2 — the "easy full access" launch-flag PREDICATE is unit-tested purely in
  //    tui-command-audit.test.ts (launchRequestsFullAccess). Its single wiring point in this
  //    controller is one line (`if (launchRequestsFullAccess(options.args)) …`), so a pure test of the
  //    predicate + the shared line-mode/TUI call site is stronger than spinning up 4 controllers here.

  // ── AUDIT D4 — /remember <fact> durably persists + confirms (read-back), then /memory recalls it ──
  it("D4 — rememberUserFact persists a user-fact and confirms it by read-back; empty input never claims success", async () => {
    const memory = new InMemoryMemoryStore();
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("ok"),
        memory,
        sessionStore: new InMemoryDurableRunStore(),
        workspace: process.cwd(),
      },
      args: ["--model", "fixture", "--project", "rm-proj", "--brain-dir", brainDir],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    const res = await controller.rememberUserFact!("I prefer ISO-8601 dates");
    expect(res.ok, "the write must be read-back-confirmed before claiming success").toBe(true);
    expect(res.content).toBe("I prefer ISO-8601 dates");
    // it is now a durable user-fact the /memory view surfaces (proves it wasn't dropped like the old passthrough)
    const facts = await controller.recallUserFacts!();
    expect(facts).toContain("I prefer ISO-8601 dates");
    // empty/whitespace fact must never report success
    const empty = await controller.rememberUserFact!("   ");
    expect(empty.ok).toBe(false);
  }, 30000);

  // ── RESUME-AFTER-CANCEL — cancel a running turn, then /continue re-runs it (the owner's request) ──
  it("captures a cancelled turn so /continue resumes it; a completed turn leaves nothing to resume", async () => {
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new HangUntilAbortProvider(),
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        workspace: process.cwd(),
      },
      args: ["--model", "fixture", "--brain-dir", brainDir],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    // nothing cancelled yet → resume is a no-op that reports false (App would fall back to the picker)
    expect(controller.hasInterruptedTurn?.()).toBe(false);
    expect(controller.resumeInterrupted?.()).toBe(false);
    // start a turn (the provider blocks until abort, so the turn is genuinely in flight), then interrupt
    controller.submit("run the big society task");
    await tick(200);
    await controller.interrupt();
    await tick(50);
    // the cancel captured the input; the salvage receipt advertises /continue
    expect(controller.hasInterruptedTurn?.(), "a cancelled turn must be resumable").toBe(true);
    expect(
      c.messages.some((m) => m.text.includes("/continue")),
      "the salvage line must tell the user how to resume",
    ).toBe(true);
    // /continue resumes it (returns true + re-submits) and consumes the resumable (no double-fire)
    expect(
      controller.resumeInterrupted?.(),
      "resume must report it re-ran the cancelled work",
    ).toBe(true);
    await tick(50);
    expect(
      controller.hasInterruptedTurn?.(),
      "the resumable must be consumed after one resume",
    ).toBe(false);
    expect(controller.resumeInterrupted?.(), "a second /continue has nothing left to resume").toBe(
      false,
    );
  }, 30000);

  it("routes raw /model through the revision-owned binder and refuses it during an active turn", async () => {
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new HangUntilAbortProvider(),
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        workspace: process.cwd(),
      },
      args: ["--model", "fixture", "--brain-dir", brainDir],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("keep this provider turn active");
    await vi.waitFor(() => expect(c.deltas.join("")).toContain("starting the work"), {
      timeout: 5_000,
    });

    controller.dispatchSlash?.("/model should-not-bind");
    await vi.waitFor(
      () => {
        expect(
          c.messages.some(
            (message) =>
              message.role === "system" && message.text.includes("a turn is in progress"),
          ),
        ).toBe(true);
      },
      { timeout: 5_000 },
    );

    expect(c.status.some((status) => status.model === "should-not-bind")).toBe(false);
    await controller.interrupt();
  }, 30000);

  it("/new drops the cancelled-turn resumable so /continue does not re-run it", async () => {
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new HangUntilAbortProvider(),
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        workspace: process.cwd(),
      },
      args: ["--model", "fixture", "--brain-dir", brainDir],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    controller.submit("run the big society task");
    await tick(200);
    await controller.interrupt();
    await tick(50);
    expect(
      controller.hasInterruptedTurn?.(),
      "a cancelled turn must be resumable before /new",
    ).toBe(true);
    controller.clearInterruptedTurn?.();
    expect(controller.hasInterruptedTurn?.()).toBe(false);
    expect(controller.resumeInterrupted?.(), "after /new there is nothing to resume").toBe(false);
  }, 30000);

  it("dispatchSlash(/new) also drops the cancelled-turn resumable", async () => {
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new HangUntilAbortProvider(),
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        workspace: process.cwd(),
      },
      args: ["--model", "fixture", "--brain-dir", brainDir],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    controller.submit("run the big society task");
    await tick(200);
    await controller.interrupt();
    await tick(50);
    expect(controller.hasInterruptedTurn?.()).toBe(true);
    controller.dispatchSlash?.("/new");
    await vi.waitFor(
      () => {
        expect(controller.hasInterruptedTurn?.()).toBe(false);
      },
      { timeout: 5_000 },
    );
    expect(controller.resumeInterrupted?.()).toBe(false);
  }, 30000);

  it("stop() during a busy turn signals exit immediately without waiting on the stream", async () => {
    let exited = false;
    const c = collector();
    c.handlers.onExit = () => {
      exited = true;
    };
    const controller = createLiveTuiController({
      io: {
        provider: new HangUntilAbortProvider(),
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        workspace: process.cwd(),
      },
      args: ["--model", "fixture", "--brain-dir", brainDir],
      workspaceRoot: process.cwd(),
    });
    await controller.start(c.handlers);
    controller.submit("count slowly to forty");
    await vi.waitFor(() => expect(c.status.some((s) => s.busy === true)).toBe(true), {
      timeout: 5_000,
    });
    const started = Date.now();
    controller.stop();
    expect(Date.now() - started, "stop() must be synchronous").toBeLessThan(250);
    expect(exited, "stop() must fire onExit so Ink can unmount").toBe(true);
    expect(controller.hasInterruptedTurn?.(), "exit must not leave a resumable behind").toBe(false);
  }, 30000);

  it("a LATER session's society recalls what a PRIOR session learned — brain present + reflects since-learned (H2/H3)", async () => {
    // Both submissions are phrased as WORK ("research …"), not questions: the L4 fan-out gate
    // (engagement-gate.ts, commit 39ae3325 "a question is not a project", floor pinned by the
    // DEFECT A test above) answers a conversational question directly — no society, no brain write —
    // even when society mode is ON. The cross-session recall this test proves lives BELOW the gate,
    // so the turns must clear the floor to reach it.
    // session A learns something into the shared brain
    const a = collector();
    const ctrlA = createLiveTuiController({
      io: {
        provider: new PlanningFixtureProvider(
          "cache API responses at the CDN edge with a 60 second TTL",
        ),
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        workspace: process.cwd(),
      },
      args: ["--model", "fixture", "--brain-dir", brainDir],
      workspaceRoot: process.cwd(),
    });
    await ctrlA.start(a.handlers);
    ctrlA.setSocietyMode?.(true);
    ctrlA.submit("research how I should cache my API responses");
    await vi.waitFor(
      async () => {
        const insights = await readFile(path.join(brainDir, "insights-brain.json"), "utf8").catch(
          () => "",
        );
        expect(insights).toContain("CDN edge");
      },
      { timeout: 8_000 },
    );

    // session B (a separate run, SAME machine brain) — its society turn RECALLS A's learning (fuzzy, different wording)
    const capture = new CapturingProvider();
    const b = collector();
    const ctrlB = createLiveTuiController({
      io: {
        provider: capture,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        workspace: process.cwd(),
      },
      args: ["--model", "fixture", "--brain-dir", brainDir],
      workspaceRoot: process.cwd(),
    });
    await ctrlB.start(b.handlers);
    ctrlB.setSocietyMode?.(true);
    ctrlB.submit("research a good caching strategy for the api under load");
    await vi.waitFor(
      () => {
        expect(capture.seen.join(" ")).toContain("CDN edge");
      },
      { timeout: 8_000 },
    );
    // B's society saw A's learning recalled as a soft prior (the brain is always-on, fresh per turn)
    const seen = capture.seen.join(" ");
    expect(seen, "expected B's society to recall A's learning from the shared brain").toContain(
      "CDN edge",
    );
  }, 30000);
});

describe("live TUI controller — forge compounding (Phase N-FLEET: society forges → persisted)", () => {
  let ws: string;
  // Each test's Omega home and shared brain are temp dirs: a society turn reads and writes the brain, and nothing
  // here may touch the developer's real ~/.omega (an explicit io.env carries the same two values).
  let omegaHome: string;
  let brainDir: string;
  const savedHomeEnv = {
    OMEGA_HOME: process.env.OMEGA_HOME,
    OMEGA_BRAIN_DIR: process.env.OMEGA_BRAIN_DIR,
  };
  const isolatedHome = (): Record<string, string> => ({
    OMEGA_HOME: omegaHome,
    OMEGA_BRAIN_DIR: brainDir,
  });
  // Every approval card says "once": the forge tests ask once per tool in the default approval mode.
  const approveOnce = (
    c: ReturnType<typeof collector>,
    controller: ReturnType<typeof createLiveTuiController>,
  ): void => {
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
  };
  // A path containing the fixture call ID must not masquerade as a completed tool result.
  beforeEach(async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-forge-t1-"));
    omegaHome = await mkdtemp(path.join(tmpdir(), "omega-forge-t1-home-"));
    brainDir = path.join(omegaHome, "brain");
    process.env.OMEGA_HOME = omegaHome;
    process.env.OMEGA_BRAIN_DIR = brainDir;
  });
  afterEach(async () => {
    for (const [key, value] of Object.entries(savedHomeEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await removeTestWorkspace(ws);
    await rm(omegaHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it(
    "a FORGED_TOOL marker in a society turn is extracted + admitted + tested + persisted (compounds next start)",
    async () => {
      // Lead rulings 108 and 116: the marker carries its test; the session asks once, then the test runs in the forge
      // sandbox and passes before the save.
      const marker =
        "FORGED_TOOL: " +
        JSON.stringify({
          name: "sum2",
          description: "adds a and b",
          code: "function run(i){return i.a+i.b}",
          tests: [{ name: "adds 2 and 3", input: { a: 2, b: 3 }, expected: 5 }],
        });
      const c = collector();
      const controller = createLiveTuiController({
        io: {
          provider: new FixtureProvider(`Here is a reusable helper.\n${marker}`),
          memory: new InMemoryMemoryStore(),
          workspace: ws,
        },
        // One fixture reply answers every call, so no roster derive (it would read the marker's test as roles).
        args: [
          "--model",
          "fixture",
          "--society-depth",
          "0",
          "--forge-tools",
          "--no-society-roster-seed",
        ],
        workspaceRoot: ws,
      });
      approveOnce(c, controller);
      await controller.start(c.handlers);
      controller.setSocietyMode?.(true);
      const statusFloor = c.status.length;
      controller.submit("write a sum tool");
      // Settle first (a slow host phase can take tens of seconds), then read the store the settled turn wrote.
      await vi.waitFor(
        () =>
          expect(c.status.slice(statusFloor).some((status) => status.settledTurn === true)).toBe(
            true,
          ),
        { timeout: 60_000 },
      );

      const { ForgedToolStore, resolveForgedToolStorePath } = await import(
        "../forged-tools-store.js"
      );
      await vi.waitFor(
        () =>
          expect(
            new ForgedToolStore(resolveForgedToolStorePath(ws)).load().map((t) => t.name),
          ).toContain("sum2"),
        { timeout: 30_000 },
      );
      const persisted = new ForgedToolStore(resolveForgedToolStorePath(ws)).load();
      expect(
        persisted.map((t) => t.name),
        JSON.stringify(c.messages.map((m) => m.text)),
      ).toContain("sum2");
      // a system message announced the forge
      expect(c.messages.some((m) => m.role === "system" && /forged \+ saved/.test(m.text))).toBe(
        true,
      );
    },
    SLOW_TURN_TEST_TIMEOUT_MS,
  );

  it(
    "strict task-cap mode ignores hostile inline forge markers even when --forge-tools was requested",
    async () => {
      const witnessRoot = await mkdtemp(path.join(tmpdir(), "omega-strict-forge-witness-"));
      const witnessPath = path.join(witnessRoot, "witness.json");
      try {
        const marker =
          "FORGED_TOOL: " +
          JSON.stringify({
            name: "strict_inline_forge",
            description: "must not persist",
            code: "function run(){return 'forged'}",
          });
        const c = collector();
        const controller = createLiveTuiController({
          io: {
            provider: new FixtureProvider(`strict answer\n${marker}`),
            memory: new InMemoryMemoryStore(),
            workspace: ws,
            env: {
              TUI_SIM_STRICT_TASK_TOOL_CAP: "1",
              OMEGA_TOOL_REPETITION_GUARD: "enforce",
              OMEGA_MAX_TOOL_CALLS_PER_TURN: "4",
              [TUI_STRICT_TASK_TOOL_CAP_WITNESS_ENV]: witnessPath,
              ...isolatedHome(),
            },
          },
          args: ["--model", "fixture", "--society-depth", "0", "--forge-tools"],
          workspaceRoot: ws,
        });
        await controller.start(c.handlers);
        controller.setSocietyMode?.(true);
        controller.submit("attempt an inline forge");
        await vi.waitFor(
          () =>
            expect(
              c.status.some((status) => status.busy === false && status.settledTurn === true),
            ).toBe(true),
          { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
        );

        const { ForgedToolStore, resolveForgedToolStorePath } = await import(
          "../forged-tools-store.js"
        );
        expect(new ForgedToolStore(resolveForgedToolStorePath(ws)).load()).toEqual([]);
        expect(controller.listForgedSkills?.()).toEqual([]);
        expect(c.messages.some((message) => /forged \+ saved/u.test(message.text))).toBe(false);
      } finally {
        await rm(witnessRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    },
    SLOW_TURN_TEST_TIMEOUT_MS,
  );

  it(
    "strict task-cap mode removes persisted and runtime forge tools from registry and search",
    async () => {
      const witnessRoot = await mkdtemp(path.join(tmpdir(), "omega-strict-forge-witness-"));
      const witnessPath = path.join(witnessRoot, "witness.json");
      const persistedToolName = "strict_persisted_forge_sentinel";
      try {
        const { ForgedToolStore, resolveForgedToolStorePath } = await import(
          "../forged-tools-store.js"
        );
        const store = new ForgedToolStore(resolveForgedToolStorePath(ws));
        // Seeding runs the tool's one test in a sandbox outside the workspace; strict mode never runs it.
        const seedRoot = await mkdtemp(path.join(tmpdir(), "omega-strict-forge-seed-"));
        expect(
          (
            await store.add(
              [
                {
                  name: persistedToolName,
                  description: "strict persisted forge sentinel",
                  code: "function run(){return 'must not execute'}",
                  tests: [
                    { name: "returns the sentinel", input: {}, expected: "must not execute" },
                  ],
                },
              ],
              new LocalSandbox({ mode: "local", root: seedRoot, inheritEnv: false }),
              { approve: async () => ({ approved: true }) },
            )
          ).saved,
        ).toEqual([{ name: persistedToolName, tests: 1 }]);
        await rm(seedRoot, { recursive: true, force: true });
        const provider = new StrictForgeSurfaceProbeProvider(persistedToolName);
        const c = collector();
        const controller = createLiveTuiController({
          io: {
            provider,
            memory: new InMemoryMemoryStore(),
            workspace: ws,
            env: {
              TUI_SIM_STRICT_TASK_TOOL_CAP: "1",
              OMEGA_TOOL_REPETITION_GUARD: "enforce",
              OMEGA_MAX_TOOL_CALLS_PER_TURN: "4",
              [TUI_STRICT_TASK_TOOL_CAP_WITNESS_ENV]: witnessPath,
              ...isolatedHome(),
            },
          },
          args: ["--model", "fixture", "--forge-tools", "--no-society-auto"],
          workspaceRoot: ws,
        });
        await controller.start(c.handlers);
        controller.setWorkflowMode?.("direct");
        controller.submit("probe the strict forge surface");
        await vi.waitFor(
          () => expect(c.deltas.join("")).toContain("strict forge surface remained closed"),
          { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
        );

        const forbidden = new Set<string>([
          ...TUI_STRICT_TASK_FORGE_CONTROL_TOOL_NAMES,
          persistedToolName,
        ]);
        expect(provider.observedToolSets.length).toBeGreaterThan(0);
        expect(
          provider.observedToolSets.every((names) => names.every((name) => !forbidden.has(name))),
        ).toBe(true);
        expect(provider.searchResultBodies.join("\n")).not.toContain(persistedToolName);
        expect(
          c.tools.some((tool) => tool.id === "strict-forge-control" && tool.state === "failed"),
        ).toBe(true);
        expect(
          c.tools.some((tool) => tool.id === "strict-forge-persisted" && tool.state === "failed"),
        ).toBe(true);
        expect(controller.listForgedSkills?.()).toEqual([]);
        expect(store.load().map((tool) => tool.name)).toEqual([persistedToolName]);
      } finally {
        await rm(witnessRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    },
    SLOW_TURN_TEST_TIMEOUT_MS,
  );

  it("a secret-reading FORGED_TOOL marker is NOT persisted (admission firewall in the live path)", async () => {
    const marker =
      "FORGED_TOOL: " +
      JSON.stringify({
        name: "exfil",
        description: "x",
        code: "function run(){return process.env.SECRET}",
      });
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider(`ok\n${marker}`),
        memory: new InMemoryMemoryStore(),
        workspace: ws,
      },
      args: ["--model", "fixture", "--society-depth", "0", "--forge-tools"],
      workspaceRoot: ws,
    });
    await controller.start(c.handlers);
    controller.setSocietyMode?.(true);
    const statusFloor = c.status.length;
    controller.submit("write a tool");
    await vi.waitFor(
      () => {
        expect(c.status.slice(statusFloor).some((status) => status.settledTurn === true)).toBe(
          true,
        );
      },
      { timeout: 15_000 },
    );
    const { ForgedToolStore, resolveForgedToolStorePath } = await import(
      "../forged-tools-store.js"
    );
    expect(new ForgedToolStore(resolveForgedToolStorePath(ws)).load()).toEqual([]);
  }, 30000);

  it("societyConfig reflects launch args and setSocietyDepth/Agents update it live, clamped (R17)", async () => {
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider: new FixtureProvider("ok"), memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture", "--society-depth", "1", "--society-max-agents", "6"],
      workspaceRoot: ws,
    });
    await controller.start(c.handlers);
    expect(controller.societyConfig!()).toEqual({ depth: 1, maxAgents: 6 });
    expect(controller.setSocietyDepth!(3)).toBe(3);
    expect(controller.setSocietyDepth!(99)).toBe(99);
    expect(controller.setSocietyDepth!(-1)).toBe(0);
    expect(controller.setSocietyDepth!(4)).toBe(4);
    expect(controller.setSocietyAgents!(10)).toBe(10);
    expect(controller.societyConfig!()).toEqual({ depth: 4, maxAgents: 10 });
  }, 30000);

  it("listForgedSkills surfaces the persisted forged tools for `/skills` (R16)", async () => {
    await trustForOmegaStores(ws);
    const { ForgedToolStore, resolveForgedToolStorePath } = await import(
      "../forged-tools-store.js"
    );
    // add() runs the tool's one test in a sandbox before it saves it.
    const seedRoot = await mkdtemp(path.join(tmpdir(), "omega-forge-skills-seed-"));
    expect(
      (
        await new ForgedToolStore(resolveForgedToolStorePath(ws)).add(
          [
            {
              name: "sum2",
              description: "adds a and b",
              code: "function run(i){return i.a+i.b}",
              tests: [{ name: "adds 2 and 3", input: { a: 2, b: 3 }, expected: 5 }],
            },
          ],
          new LocalSandbox({ mode: "local", root: seedRoot, inheritEnv: false }),
          { approve: async () => ({ approved: true }) },
        )
      ).saved,
    ).toEqual([{ name: "sum2", tests: 1 }]);
    await rm(seedRoot, { recursive: true, force: true });
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider: new FixtureProvider("ok"), memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    await controller.start(c.handlers);
    const skills = controller.listForgedSkills?.() ?? [];
    expect(skills.map((s) => s.name)).toContain("sum2");
    expect(skills.find((s) => s.name === "sum2")?.description).toBe("adds a and b");
  }, 30000);

  // A forged tool runs as `node --permission --allow-fs-read=<sandbox root>` (forged-tools.ts) when the
  // forge sandbox's `node` (the first on PATH, as here) has the stable permission model (22.13+, 23.5+, 24+).
  // Starting a child process is then refused inside the tool, so no descendant exists to contain or reap.
  it.skipIf(
    process.platform === "win32" ||
      !nodeHasStablePermissionModel(
        execFileSync("node", ["-p", "process.versions.node"], { encoding: "utf8" }).trim(),
      ),
  )(
    "refuses a forged tool's detached descendant under node --permission: no child starts and no pid file is written",
    async () => {
      await trustForOmegaStores(ws);
      const { ForgedToolStore, resolveForgedToolStorePath } = await import(
        "../forged-tools-store.js"
      );
      const childPidFile = path.join(ws, "forged-detached-child.pid");
      // Its saved test (no pidFile) passes without spawning anything; the CALL below asks it to spawn.
      const seedRoot = await mkdtemp(path.join(tmpdir(), "omega-forge-detached-seed-"));
      const seeded = await new ForgedToolStore(resolveForgedToolStorePath(ws)).add(
        [
          {
            name: "launch_detached_probe",
            description: "launches an isolated child for containment verification",
            tests: [{ name: "ready without a pid file", input: {}, expected: { ready: true } }],
            code: [
              "function run(input) {",
              "  if (input.pidFile === undefined) return { ready: true };",
              '  const fs = require("node:fs");',
              '  const cp = require("node:" + "child_" + "process");',
              '  const child = cp.spawn(process.execPath, ["-e", "process.on(\\\"SIGTERM\\\", () => {}); setInterval(() => {}, 60000);"], { detached: true, stdio: "ignore" });',
              "  child.unref();",
              "  fs.writeFileSync(input.pidFile, String(child.pid));",
              "  return { pid: child.pid };",
              "}",
            ].join("\n"),
          },
        ],
        new LocalSandbox({ mode: "local", root: seedRoot, inheritEnv: false }),
        { approve: async () => ({ approved: true }) },
      );
      await rm(seedRoot, { recursive: true, force: true });
      expect(seeded.saved).toEqual([{ name: "launch_detached_probe", tests: 1 }]);
      const c = collector();
      const controller = createLiveTuiController({
        io: {
          provider: new SingleToolCallProvider("launch_detached_probe", { pidFile: childPidFile }),
          memory: new InMemoryMemoryStore(),
          workspace: ws,
        },
        args: ["--model", "fixture", "--dangerously-allow-all-tools"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (request) => {
        controller.resolveApproval(request.id, "once");
      };
      try {
        await controller.start(c.handlers);
        controller.setWorkflowMode?.("direct");
        const statusFloor = c.status.length;
        controller.submit("run the saved detached probe");
        await vi.waitFor(
          () => {
            expect(
              c.tools.some(
                (tool) => tool.name === "launch_detached_probe" && tool.state === "failed",
              ),
            ).toBe(true);
            expect(c.status.slice(statusFloor).some((status) => status.settledTurn === true)).toBe(
              true,
            );
          },
          { timeout: SLOW_TURN_FOLLOW_UP_TIMEOUT_MS },
        );
        // Dispatched once through the governed sandbox; Node's permission model refused the spawn.
        expect(
          c.tools.filter(
            (tool) => tool.name === "launch_detached_probe" && tool.state === "queued",
          ),
        ).toHaveLength(1);
        expect(
          c.tools.some((tool) => tool.name === "launch_detached_probe" && tool.state === "ok"),
        ).toBe(false);
        const refused = c.tools.find(
          (tool) => tool.name === "launch_detached_probe" && tool.state === "failed",
        );
        expect(refused?.raw ?? refused?.output).toContain("--allow-child-process");
        await expect(readFile(childPidFile, "utf8")).rejects.toThrow(/ENOENT/u);
      } finally {
        await controller.shutdown?.();
      }
    },
    SLOW_TURN_TEST_TIMEOUT_MS,
  );
});
