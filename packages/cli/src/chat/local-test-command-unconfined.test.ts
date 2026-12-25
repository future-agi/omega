// `/test` and `/lint` follow the rule of the agent's own commands: where the shell is not isolated they ask first. Where
// nobody can answer they run as before, and one line on stderr says so.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiApprovalRequest, TuiEventHandlers } from "./tui/types.js";
import type { ChatConfirmRequest } from "./types.js";

// vitest.setup.ts pins an isolated shell; this file switches the answer per test.
const host = vi.hoisted(() => ({ unconfined: true, refuses: false }));
vi.mock("./shell-confinement-posture.js", async () => ({
  ...(await vi.importActual<object>("./shell-confinement-posture.js")),
  chatShellUnconfined: () => host.unconfined,
  confinementReportUnconfined: () => host.unconfined,
  chatShellConfined: () => false,
  chatShellRefusesCommands: () => host.refuses,
}));

const roots: string[] = [];
beforeEach(() => {
  Object.assign(host, { unconfined: true, refuses: false });
});
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const provider: ModelProvider = {
  id: "fixture-test-command",
  supports: ["text"],
  generate: async () => {
    throw new Error("no model turn was expected");
  },
};
async function setup(): Promise<{ workspace: string; env: NodeJS.ProcessEnv }> {
  const workspace = await mkdtemp(path.join(tmpdir(), "omega-test-command-"));
  const home = await mkdtemp(path.join(tmpdir(), "omega-test-command-home-"));
  roots.push(workspace, home);
  return {
    workspace,
    env: { PATH: process.env["PATH"], HOME: home, OMEGA_HOME: home, OMEGA_TELEMETRY: "0" },
  };
}

/** A line-mode chat that gets `lines`; `answer` is what a person says to each question, undefined where nobody can answer. */
async function chat(
  lines: readonly string[],
  answer: boolean | undefined,
  args: readonly string[] = [],
): Promise<{ stdout: string; stderr: string; asked: ChatConfirmRequest[] }> {
  const { workspace, env } = await setup();
  const out: string[] = [];
  const err: string[] = [];
  const asked: ChatConfirmRequest[] = [];
  const code = await chatCommand(
    ["--model", "fixture", "--session", "test-command", "--trust-directory", "trusted", ...args],
    {
      stdout: { write: (text: string) => out.push(text) > 0 },
      stderr: { write: (text: string) => err.push(text) > 0 },
      isTty: answer !== undefined,
      provider,
      workspace,
      env,
      ...(answer === undefined
        ? {}
        : {
            confirm: async (request: ChatConfirmRequest) => {
              asked.push(request);
              return answer;
            },
          }),
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      stdin: (async function* () {
        yield* [...lines, "/exit"];
      })(),
    },
  );
  expect(code).toBe(0);
  return { stdout: out.join("").replaceAll(workspace, "WORKSPACE"), stderr: err.join(""), asked };
}
const RAN = /\u2502 WORD-1\n/u;
const NOBODY = "runs without a question, because nobody here can answer one";

describe("/test and /lint where the shell is not isolated", () => {
  it.each(["/test", "/lint"])(
    "%s asks first, once or deny only, and a no leaves the command unrun",
    async (command) => {
      const declined = await chat([`${command} echo WORD-1`], false);
      expect(
        declined.asked.map(({ command: line, factor, grants }) => ({ line, factor, grants })),
      ).toEqual([{ line: "echo WORD-1", factor: "unconfined_shell", grants: [] }]);
      expect(declined.stdout).not.toMatch(RAN);
      expect(declined.stdout).toContain("declined: low-risk command not run.");
      expect((await chat([`${command} echo WORD-1`], true)).stdout).toMatch(RAN);
    },
    60_000,
  );

  it("runs where nobody can answer, with the same output and one line on stderr", async () => {
    const open = await chat(["/test echo WORD-1"], undefined);
    expect(open.stdout).toMatch(RAN);
    expect(open.stderr.split("\n").filter((line) => line.includes(NOBODY))).toEqual([
      `omega chat: /test ${NOBODY}. This host does not isolate shell commands fully; see omega doctor sandbox.`,
    ]);
    host.unconfined = false;
    const isolated = await chat(["/test echo WORD-1"], undefined);
    expect(isolated.stderr).not.toContain(NOBODY);
    expect(open.stdout).toBe(isolated.stdout);
  }, 60_000);

  it("asks nothing in full access, where the shell is isolated, where the sandbox starts no command, and for a line of your own", async () => {
    expect(
      (await chat(["/test echo WORD-1"], false, ["--dangerously-allow-all-tools"])).asked,
    ).toEqual([]);
    expect((await chat(["!echo WORD-1", "/run echo WORD-1"], false)).asked).toEqual([]);
    host.refuses = true;
    expect((await chat(["/test echo WORD-1"], false)).asked).toEqual([]);
    Object.assign(host, { refuses: false, unconfined: false });
    const isolated = await chat(["/test echo WORD-1"], false);
    expect(isolated.asked).toEqual([]);
    expect(isolated.stdout).toMatch(RAN);
  }, 90_000);

  it("shows the card in a full-screen chat", async () => {
    const { workspace, env } = await setup();
    const cards: TuiApprovalRequest[] = [];
    const texts: string[] = [];
    const handlers: TuiEventHandlers = {
      onMessage: (message) => texts.push(message.text),
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: () => {},
      onApproval: (card) => cards.push(card),
      onModelOptions: () => {},
      onExit: () => {},
    };
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace, env },
      args: ["--model", "fixture", "--no-society-auto"],
      workspaceRoot: workspace,
    });
    try {
      await controller.start(handlers);
      controller.dispatchSlash!("/test echo WORD-1");
      await vi.waitFor(() => expect(cards).toHaveLength(1), { timeout: 10_000 });
      await controller.resolveApproval(cards[0]!.id, "deny");
      await vi.waitFor(
        () => expect(texts.join("\n")).toContain("declined: low-risk command not run."),
        { timeout: 10_000 },
      );
      expect(texts.join("\n")).not.toMatch(RAN);
    } finally {
      if (controller.shutdown !== undefined) await controller.shutdown();
      else controller.stop();
    }
  }, 60_000);
});
