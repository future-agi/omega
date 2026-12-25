import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { viewCommandOutputWithHeadShare } from "./command-output-view.js";
import {
  BasalGangliaStagnationTracker,
  buildEpisodicInvariantLedger,
  isPrematureStopResponse,
  resolveApexFeatureFlags,
  StepwiseToolResultPruner,
} from "./omega-apex-organs.js";
import { applyFileEdits } from "./file-edit-apply.js";
import { COMMAND_OUTPUT_APEX_HEAD_SHARE, normalizeBuiltinToolArgs } from "./omega-apex-organs.js";
import { defineTool, ToolRegistry } from "./tools.js";
import type { Message } from "./types.js";

describe("omega-apex floor & cognitive-swarm primitives", () => {
  describe("A1: cross-harness argument aliasing & parameter signature errors", () => {
    it("normalizes shell, file_read, file_write, and edit_file aliases including nested edits[]", () => {
      expect(normalizeBuiltinToolArgs("shell", { cmd: "echo hi", timeout_seconds: "45" })).toEqual({
        command: "echo hi",
        timeoutMs: 45_000,
      });
      expect(
        normalizeBuiltinToolArgs("file_read", { file_path: "a.ts", start_line: 10, max_lines: 50 }),
      ).toEqual({
        path: "a.ts",
        offset: 10,
        limit: 50,
      });
      expect(
        normalizeBuiltinToolArgs("file_write", { filename: "b.ts", contents: "hello" }),
      ).toEqual({
        path: "b.ts",
        content: "hello",
      });
      expect(
        normalizeBuiltinToolArgs("edit_file", {
          file_path: "c.ts",
          edits: [{ old_string: "foo", new_string: "bar" }],
        }),
      ).toEqual({
        path: "c.ts",
        edits: [{ oldString: "foo", newString: "bar" }],
      });
    });

    it("executes aliased args through ToolRegistry and appends expected parameter signatures on error", async () => {
      const registry = new ToolRegistry({ validateInput: true });
      registry.register(
        defineTool({
          name: "file_read",
          description: "Read a file",
          inputSchema: {
            type: "object",
            properties: {
              path: { type: "string" },
              offset: { type: "number" },
            },
            required: ["path"],
            additionalProperties: false,
          },
          async execute(input) {
            return { receivedPath: input.path };
          },
        }),
      );
      const prevSurface = process.env["OMEGA_CHAT_TOOL_SURFACE"];
      process.env["OMEGA_CHAT_TOOL_SURFACE"] = "apex";
      let okRes;
      try {
        okRes = await registry.execute("file_read", { file_path: "README.md" }, {} as never);
      } finally {
        if (prevSurface === undefined) delete process.env["OMEGA_CHAT_TOOL_SURFACE"];
        else process.env["OMEGA_CHAT_TOOL_SURFACE"] = prevSurface;
      }
      expect(okRes.ok).toBe(true);
      expect(okRes.content).toEqual({ receivedPath: "README.md" });

      const errRes = await registry.execute("file_read", {}, {} as never);
      expect(errRes.ok).toBe(false);
      expect(errRes.error).toContain("Expected parameters:");
      expect(errRes.error).toContain("path (string, required)");
    });
  });

  describe("A3: 1/3 head + 2/3 tail command output truncation", () => {
    it("allocates ~33% head and ~67% tail so trailing stack traces survive", () => {
      expect(COMMAND_OUTPUT_APEX_HEAD_SHARE).toBe(0.33);
      const lines = Array.from(
        { length: 400 },
        (_, i) => `line-${String(i + 1).padStart(3, "0")}: ${"x".repeat(40)}`,
      );
      const view = viewCommandOutputWithHeadShare(
        lines.join("\n"),
        3_000,
        COMMAND_OUTPUT_APEX_HEAD_SHARE,
      );
      expect(view).toBeDefined();
      expect(view!.tail.length).toBeGreaterThan(view!.head.length * 1.5);
      expect(view!.tail).toContain("line-400:");
    });
  });

  describe("A5: exhaustive multi-hunk edit diagnostics with tab-marked closestMatch", () => {
    it("reports all missing hunks with numbered lines, tab markers, and unchanged guarantee", () => {
      const src =
        "function demo() {\n\tconst alpha = 1;\n\tconst beta = 2;\n\treturn alpha + beta;\n}\n";
      const outcome = applyFileEdits(src, [
        {
          oldString: "function demo() {\n\tconst alpha = 999;",
          newString: "function demo() {\n\tconst alpha = 2;",
        },
        {
          oldString: "\tconst beta = 2;\n\treturn alpha * beta;",
          newString: "\tconst beta = 3;\n\treturn alpha + beta;",
        },
      ]);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error).toContain("edit 1:");
        expect(outcome.error).toContain("edit 2:");
        expect(outcome.error).toContain("No edit was applied; the file is unchanged.");
        expect(outcome.error).toContain("→\t");
      }
    });
  });

  describe("B1: StepwiseToolResultPruner + buildEpisodicInvariantLedger", () => {
    it("prunes monotonically to disk on threshold crossing and preserves prefix stability between steps", () => {
      const dir = mkdtempSync(path.join(tmpdir(), "omega-pruner-test-"));
      try {
        const pruner = new StepwiseToolResultPruner({
          atTokens: 200,
          stepTokens: 5_000,
          minChars: 200,
          keepRecent: 1,
          outputDir: dir,
        });
        const longText = Array.from({ length: 40 }, (_, i) => `log-line-${i + 1}: payload`).join(
          "\n",
        );
        const messages: Message[] = [
          { role: "user", content: "fix bug" },
          { role: "tool", name: "shell", toolCallId: "call-1", content: longText },
          { role: "tool", name: "shell", toolCallId: "call-2", content: "recent-short" },
        ];
        const first = pruner.prune(messages);
        expect(first.stepped).toBe(true);
        const prunedContent = String(first.messages[1]!.content);
        expect(prunedContent).toContain("archived to preserve working memory");
        expect(prunedContent).toContain("log-line-40: payload");
        const match = /Full text: ([^\s]+)/u.exec(prunedContent);
        expect(match).not.toBeNull();
        expect(existsSync(match![1]!)).toBe(true);
        expect(readFileSync(match![1]!, "utf8")).toBe(longText);

        // Next call below nextAt keeps exact same prefix with stepped=false
        const second = pruner.prune([...messages, { role: "assistant", content: "continuing" }]);
        expect(second.stepped).toBe(false);
        expect(second.messages[1]!.content).toBe(prunedContent);

        const ledger = buildEpisodicInvariantLedger({
          goal: "Fix parser bug",
          modifiedFiles: ["src/parser.ts"],
        });
        expect(ledger).toContain("[Episodic Invariant Ledger");
        expect(ledger).toContain("src/parser.ts");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("B2: BasalGangliaStagnationTracker", () => {
    it("emits pivot directive on 3 identical failure signatures, enforces cooldown & max pivots, and never throws", () => {
      const tracker = new BasalGangliaStagnationTracker(3, 2, 5);
      const msgs: Message[] = [];
      const fail = (id: string, line: number): Message => ({
        role: "tool",
        name: "shell",
        toolCallId: id,
        content: JSON.stringify({ exitCode: 1, stderr: `AssertionError at line ${line}` }),
      });

      msgs.push(fail("c1", 10));
      expect(tracker.observe(msgs, 1)).toBeUndefined();
      msgs.push(fail("c2", 12));
      expect(tracker.observe(msgs, 2)).toBeUndefined();
      msgs.push(fail("c3", 14));
      const pivot1 = tracker.observe(msgs, 3);
      expect(pivot1).toContain("[Metacognitive Pivot]");
      expect(pivot1).toContain("git diff --stat");

      // Inside cooldown (turn 6 < 3 + 5): does not re-fire
      msgs.push(fail("c4", 16));
      expect(tracker.observe(msgs, 5)).toBeUndefined();
      msgs.push(fail("c5", 18));
      expect(tracker.observe(msgs, 6)).toBeUndefined();
      msgs.push(fail("c6", 20));
      expect(tracker.observe(msgs, 7)).toBeUndefined();

      // After cooldown (turn 8 >= 3 + 5): fires second pivot on next failure
      msgs.push(fail("c7", 22));
      expect(tracker.observe(msgs, 8)).toContain("[Metacognitive Pivot]");

      // Max 2 pivots reached: never fires a 3rd pivot and never aborts
      msgs.push(fail("c8", 24));
      expect(tracker.observe(msgs, 15)).toBeUndefined();
      msgs.push(fail("c9", 26));
      expect(tracker.observe(msgs, 16)).toBeUndefined();
      msgs.push(fail("c10", 28));
      expect(tracker.observe(msgs, 17)).toBeUndefined();
    });
  });

  describe("Premature-Stop Guard", () => {
    it("catches empty 0-token stops and plan-only zero-tool stops while allowing real answers", () => {
      expect(isPrematureStopResponse("", false)).toBe(true);
      expect(isPrematureStopResponse("   \n", true)).toBe(true);
      expect(isPrematureStopResponse("Let me inspect the repository layout first.", false)).toBe(
        true,
      );
      expect(isPrematureStopResponse("Plan: 1. Read config 2. Edit handler", false)).toBe(true);
      expect(isPrematureStopResponse("Let me know if you need anything else.", true)).toBe(false);
      expect(
        isPrematureStopResponse("Fixed the parser bug and verified all tests pass.", false),
      ).toBe(false);
    });
  });

  describe("resolveApexFeatureFlags safe-by-default ergonomics", () => {
    it("enables B1 (turn >= 6) and B2 by default in omega chat sessions, keeps raw runtime deterministic, enables headless file-backed stdio, and respects =0 opt-outs", () => {
      const chatDefaults = resolveApexFeatureFlags({ OMEGA_CHAT_SESSION: "1" }, { isTty: false });
      expect(chatDefaults.apexMode).toBe(false);
      expect(chatDefaults.prunerEnabled).toBe(true);
      expect(chatDefaults.prunerMinTurn).toBe(6);
      expect(chatDefaults.stagnationPivotEnabled).toBe(true);
      expect(chatDefaults.prematureStopGuardEnabled).toBe(false);
      expect(chatDefaults.fileBackedStdioEnabled).toBe(true);

      const rawRuntimeDefaults = resolveApexFeatureFlags({}, { isTty: true });
      expect(rawRuntimeDefaults.prunerEnabled).toBe(false);
      expect(rawRuntimeDefaults.stagnationPivotEnabled).toBe(false);
      expect(rawRuntimeDefaults.fileBackedStdioEnabled).toBe(false);

      const apexOn = resolveApexFeatureFlags({ OMEGA_CHAT_TOOL_SURFACE: "apex" }, { isTty: true });
      expect(apexOn.apexMode).toBe(true);
      expect(apexOn.prunerEnabled).toBe(true);
      expect(apexOn.prunerMinTurn).toBe(1);
      expect(apexOn.stagnationPivotEnabled).toBe(true);
      expect(apexOn.prematureStopGuardEnabled).toBe(true);
      expect(apexOn.fileBackedStdioEnabled).toBe(true);

      const optedOut = resolveApexFeatureFlags(
        {
          OMEGA_CHAT_SESSION: "1",
          OMEGA_APEX_PRUNER: "0",
          OMEGA_APEX_STAGNATION_PIVOT: "0",
          OMEGA_SHELL_FILE_STDIO: "0",
        },
        { isTty: false },
      );
      expect(optedOut.prunerEnabled).toBe(false);
      expect(optedOut.stagnationPivotEnabled).toBe(false);
      expect(optedOut.fileBackedStdioEnabled).toBe(false);
    });
  });
});
