import { describe, expect, it } from "vitest";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { createBackgroundLaneSlashCommands, type BackgroundLaneSlashContext } from "./background-lane-surface.js";
import * as laneSurface from "./background-lane-surface.js";
import type { ChatBackgroundContinueRequest, ChatBackgroundContinueResult } from "./background-runtime.js";

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return {
    stdout: { write(value: string): boolean { buffer.push(value); return true; } },
    text: () => buffer.join(""),
  };
}

function jsonLines(output: string): Array<Record<string, unknown>> {
  return output.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as Record<string, unknown>);
}

function harness(result: ChatBackgroundContinueResult, globalJson = false) {
  const out = capture();
  const requests: ChatBackgroundContinueRequest[] = [];
  const commands = createBackgroundLaneSlashCommands<BackgroundLaneSlashContext>({
    io: { stdout: out.stdout } as never,
    json: globalJson,
    getBackgroundTasks: () => [],
    waitForRunningBackgroundTasks: async () => {},
    startBackgroundTask: async () => {},
    resumeBackgroundTask: async () => "",
    cancelBackgroundTask: async () => "",
    routeMergeTask: (id: string) => ({ id }),
    continueBackgroundTask: async (request: ChatBackgroundContinueRequest) => {
      requests.push(request);
      return result;
    },
  } as never);
  const command = commands.find((entry) => entry.name === "/continue-task") as ChatSlashCommand<BackgroundLaneSlashContext> | undefined;
  const ctx: BackgroundLaneSlashContext = { pendingTurnInput: undefined };
  const run = async (line: string): Promise<void> => {
    if (command === undefined) {
      throw new Error("/continue-task is not registered");
    }
    await command.run(line, ctx as never);
  };
  return { out, requests, run, ctx };
}

const CONTINUED: ChatBackgroundContinueResult = {
  ok: true,
  mode: "continued",
  id: "bg-1",
  status: "running",
  attempt: 2,
  carriedMessages: 6,
  worktree: { path: "/fixture/worktrees/bg-1", branch: "omega/bg-1", baseRef: "abc123" },
};

describe("/continue-task", () => {
  it("/continue-task <id> <message> writes the runtime receipt to the command io", async () => {
    const h = harness(CONTINUED);
    await h.run("/continue-task bg-1 now add tests for the edge case");
    expect(h.requests).toEqual([{ id: "bg-1", message: "now add tests for the edge case", source: "operator" }]);
    const text = h.out.text();
    expect(text).toContain("bg-1");
    expect(text).toMatch(/continu/i);
    expect(text).toContain("/fixture/worktrees/bg-1");
    expect(h.ctx.pendingTurnInput).toBeUndefined();
  });

  it("/continue-task without a message is a missing-arguments command error", async () => {
    for (const line of ["/continue-task --json", "/continue-task bg-1 --json"]) {
      const h = harness(CONTINUED);
      await h.run(line);
      expect(h.requests).toEqual([]);
      const errors = jsonLines(h.out.text()).map((entry) => entry.commandError as Record<string, unknown> | undefined);
      expect(errors[0]).toMatchObject({
        protocol: "omega-chat-command-error/v0",
        token: "/continue-task",
        reason: "missing-arguments",
      });
    }
    const plain = harness(CONTINUED);
    await plain.run("/continue-task bg-1");
    expect(plain.requests).toEqual([]);
    expect(plain.out.text()).toContain("Command not run: /continue-task missing required arguments.");
  });

  it("/continue-task --json emits a continueTask receipt with the lane protocol", async () => {
    const refused = harness({ ok: false, id: "bg-1", reason: "not_found" });
    await refused.run("/continue-task bg-1 hello --json");
    expect(refused.out.text()).toBe(
      `${JSON.stringify({ continueTask: { protocol: "omega-chat-background-lane/v0", ok: false, id: "bg-1", reason: "not_found" } })}\n`,
    );

    const continued = harness(CONTINUED, true);
    await continued.run("/continue-task bg-1 keep going");
    const receipt = jsonLines(continued.out.text())[0]?.continueTask as Record<string, unknown>;
    expect(receipt).toMatchObject({
      protocol: "omega-chat-background-lane/v0",
      ok: true,
      id: "bg-1",
      mode: "continued",
      status: "running",
      attempt: 2,
      worktree: CONTINUED.worktree,
    });
    expect(laneSurface.formatBackgroundContinueReceipt({ ok: false, id: "bg-9", reason: "worktree_released", status: "done" }, true))
      .toContain('"reason":"worktree_released"');
  });

  it("/continue-task on a running lane reports the message was steered", async () => {
    const receiptLine = "↪ steering background lane bg-2 — folds in at its next tool boundary";
    const h = harness({ ok: true, mode: "steered", id: "bg-2", status: "running", boundaryReachable: true, receipt: receiptLine });
    await h.run("/continue-task bg-2 use the v2 parser");
    expect(h.requests).toEqual([{ id: "bg-2", message: "use the v2 parser", source: "operator" }]);
    expect(h.out.text()).toContain(receiptLine);

    const json = harness({ ok: true, mode: "steered", id: "bg-2", status: "running", boundaryReachable: false, receipt: receiptLine });
    await json.run("/continue-task bg-2 use the v2 parser --json");
    expect(jsonLines(json.out.text())[0]?.continueTask).toMatchObject({ ok: true, id: "bg-2", mode: "steered", status: "running" });
  });

  it("/continue-task without a runtime continue path answers not_found or background_runtime_not_ready", async () => {
    const out = capture();
    const commands = createBackgroundLaneSlashCommands<BackgroundLaneSlashContext>({
      io: { stdout: out.stdout } as never,
      json: true,
      getBackgroundTasks: () => [{ id: "bg-1", target: "researcher", task: "t", status: "done", startedAt: "2026-01-01T00:00:00.000Z", carriedTurns: 0, promise: Promise.resolve() }],
      waitForRunningBackgroundTasks: async () => {},
      startBackgroundTask: async () => {},
      resumeBackgroundTask: async () => "",
      cancelBackgroundTask: async () => "",
      routeMergeTask: (id: string) => ({ id }),
    } as never);
    const command = commands.find((entry) => entry.name === "/continue-task");
    await command?.run("/continue-task bg-7 hello", { pendingTurnInput: undefined } as never);
    await command?.run("/continue-task bg-1 hello", { pendingTurnInput: undefined } as never);
    expect(jsonLines(out.text()).map((line) => line.continueTask)).toEqual([
      { protocol: "omega-chat-background-lane/v0", ok: false, id: "bg-7", reason: "not_found" },
      { protocol: "omega-chat-background-lane/v0", ok: false, id: "bg-1", reason: "background_runtime_not_ready", status: "done" },
    ]);
  });
});
