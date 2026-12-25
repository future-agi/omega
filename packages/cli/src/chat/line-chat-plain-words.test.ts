// The line chat at a terminal speaks to a person; a pipe, `-p` and `/verbose` get the rows 1.x prints.
import type { ToolResult } from "@omega/core";
import { describe, expect, it } from "vitest";
import { createDefaultChatOperatorState } from "./operator-state.js";
import { renderChatTurnStatusline } from "./statusline-runtime.js";
import { handleStreamRender, renderToolResultCard } from "./stream-records.js";
import { speaksToPerson } from "./terminal-io.js";
import { toolSecretNoticeLines } from "./tool-secret-notice.js";
import { wordsNotForThePerson } from "./tui/plain-screen-words.test-helper.js";
import { renderFailedTurnOutput } from "./turn-output.js";

function io(isTty: boolean, oneShot = false) {
  const rows: string[] = [];
  const stdout = { isTTY: isTty, columns: 100, write: (text: string) => rows.push(text) > 0 };
  return {
    io: { stdout, stderr: stdout, isTty, ...(oneShot ? { oneShot: true } : {}) } as never,
    text: () => rows.join(""),
  };
}

const NOTE =
  "Use society_status first, then ground completion claims in workflow_status and task-tree receipts.";
const RESULTS: readonly ToolResult[] = [
  {
    id: "1",
    name: "society_status",
    ok: true,
    content: { ok: true, taskDistribution: { threeLaneBreakdown: true }, nextActions: [NOTE] },
  },
  { id: "2", name: "workflow_status", ok: true, content: { ok: true, nextActions: [NOTE] } },
  {
    id: "3",
    name: "run_task_tree",
    ok: true,
    content: {
      ok: true,
      protocol: "omega-chat-task-tree-run/v0",
      stopReason: "single_path",
      phase: "single",
      executes: false,
    },
  },
  {
    id: "4",
    name: "run_task_tree",
    ok: false,
    content: null,
    error:
      "Invalid input for run_task_tree: input.x is not an allowed property. Fix the arguments and call the tool again.",
  },
  {
    id: "5",
    name: "society:file_read",
    ok: true,
    content: { tool: "file_read", subtaskId: "task-tree:society:compare" },
  },
];

const call = (person: boolean) => {
  const out = io(true);
  handleStreamRender(
    {
      kind: "model.stream.tool_call",
      toolCall: { id: "1", name: "drive_task_tree", arguments: { route: "auto", waitMs: 300 } },
    },
    out.io,
    () => undefined,
    false,
    false,
    person,
  );
  return out.text();
};

describe("the line chat at a terminal", () => {
  it("names what Omega's own tools do and how they ended", () => {
    const shown = RESULTS.map((result) => renderToolResultCard(result, { person: true }));
    expect(shown.flatMap(wordsNotForThePerson)).toEqual([]);
    expect(shown[0]).toBe("");
    expect(shown[2]).toBe(" → no plan needed\n");
    expect(call(true)).toBe("\n  ◦ Continue plan\n");
  });

  it("keeps the receipt rows for a script and with /verbose", () => {
    expect(speaksToPerson(io(true).io)).toBe(true);
    expect(speaksToPerson(io(true).io, true)).toBe(false);
    expect(speaksToPerson(io(false).io)).toBe(false);
    expect(speaksToPerson(io(true, true).io)).toBe(false);
    const rows = RESULTS.map((result) => renderToolResultCard(result));
    expect(rows[0]).toContain("society three-lane y");
    expect(rows[2]).toContain("run single_path");
    expect(rows[3]).toContain(
      "run_task_tree failed: Invalid input for run_task_tree: input.x is not an allowed property.",
    );
    expect(call(false)).toBe("\n  ◦ drive_task_tree\n");
  });

  it("a failed message is the cause and the next step", () => {
    const failed = (isTty: boolean, verbose: boolean) => {
      const out = io(isTty);
      const input = {
        io: out.io,
        json: false,
        verbose,
        turn: 1,
        line: "hello",
        message: "Model provider x failed: 418 teapot",
        attempt: 1,
        maxAttempts: 4,
      };
      renderFailedTurnOutput(input);
      return out.text();
    };
    expect(wordsNotForThePerson(failed(true, false))).toEqual([]);
    expect(failed(true, false)).toContain("Turn failed.");
    expect(failed(true, true)).toContain("State: failed fast on attempt 1/4");
    expect(failed(false, false)).toContain("Details withheld.");
  });

  it("prints no status row after a failed message", () => {
    const row = (isTty: boolean, oneShot = false) => {
      const out = io(isTty, oneShot);
      renderChatTurnStatusline({
        io: out.io,
        json: false,
        isTty,
        operatorState: createDefaultChatOperatorState(),
        sessionId: "s",
        projectId: "p",
        model: "m",
        providerId: "x",
        turn: 1,
        historyMessages: 2,
        pinnedContexts: 0,
        cost: { inputTokens: 0, outputTokens: 0, usd: 0, priced: false } as never,
        backgroundTasks: [],
        toolCount: 3,
        agentId: "a",
        learningEnabled: false,
        responseStatus: "blocked",
        responseDetail: "failed",
        readiness: "blocked",
      });
      return out.text();
    };
    expect(row(true)).toBe("");
    expect(row(false)).toContain("status=recovery");
    expect(row(true, true)).toContain("status=recovery");
  });

  it("a masked field of Omega's own receipt is no news for the person", () => {
    const run = { toolResults: [RESULTS[1]!], messages: [] };
    const events = [
      { kind: "tool.finished", data: { callId: "2" } },
      {
        kind: "tool.result.redacted",
        data: { callId: "2", toolName: "workflow_status", redactions: 3, fields: 3, spans: 0 },
      },
    ];
    expect(toolSecretNoticeLines(run as never, events as never, 0)).toHaveLength(1);
    expect(toolSecretNoticeLines(run as never, events as never, 0, true)).toEqual([]);
  });
});
