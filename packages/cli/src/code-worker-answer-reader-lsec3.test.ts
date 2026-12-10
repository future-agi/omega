import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import type { ModelProvider } from "@omega/core";
import { expect, it } from "vitest";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { codeWorkerAnswerReader } from "./code-worker-answer-reader.js";
import { runCodeWorkerChatRuntime } from "./code-worker-chat-runtime.js";
import type { CodeWorkerApprovalTerminal } from "./code-worker-forged-tool-approval.js";
import { codeWorkerRepl } from "./code-worker-repl-command.js";

it("treats split CRLF across tickets as one Enter", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const reader = codeWorkerAnswerReader(stdin);
  try {
    const first = reader.read(stdout, () => {});
    stdin.write("first\r");
    await expect(first).resolves.toEqual({ line: "first", ending: "answer" });

    const second = reader.read(stdout, () => {});
    stdin.write(Buffer.from("\n"));
    stdin.write("second\r\n");
    await expect(second).resolves.toEqual({ line: "second", ending: "answer" });

    const empty = reader.read(stdout, () => {});
    stdin.write("\n");
    await expect(empty).resolves.toEqual({ line: "", ending: "answer" });
  } finally {
    reader.close();
    stdin.destroy();
    stdout.destroy();
  }
});

it("consumes the LF half while idle without swallowing the next ticket's Enter", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const reader = codeWorkerAnswerReader(stdin);
  try {
    const first = reader.read(stdout, () => {});
    stdin.write("first\r");
    await expect(first).resolves.toEqual({ line: "first", ending: "answer" });
    stdin.write("\n");

    const second = reader.read(stdout, () => {}, 100);
    stdin.write("\n");
    await expect(second).resolves.toEqual({ line: "", ending: "answer" });
  } finally {
    reader.close();
    stdin.destroy();
    stdout.destroy();
  }
});

it("discards input delivered during the card's render", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const reader = codeWorkerAnswerReader(stdin);
  try {
    const answer = reader.read(stdout, () => {
      stdin.write("before display\r");
      stdout.write("Card displayed");
    });
    stdin.write("after display\r");
    await expect(answer).resolves.toEqual({ line: "after display", ending: "answer" });
  } finally {
    reader.close();
    stdin.destroy();
    stdout.destroy();
  }
});

it("restores the terminal after a standalone governed run with no tool calls", async () => {
  const { stdin, stdout, run, cleanup } = await workerTerminalFixture();
  const listenerCount = stdin.listenerCount("data");
  try {
    const result = await run({ stdin, stdout });
    expect(result.output.toolResults).toEqual([]);
    expect({ raw: stdin.isRaw, listeners: stdin.listenerCount("data"), paused: stdin.isPaused() }).toEqual({
      raw: false, listeners: listenerCount, paused: true
    });
  } finally {
    await cleanup();
  }
});

it("preserves the caller's raw mode and flowing input on release", async () => {
  const { stdin, stdout, run, cleanup } = await workerTerminalFixture();
  const consume = () => {};
  stdin.setRawMode(true);
  stdin.on("data", consume);
  try {
    await run({ stdin, stdout });
    expect(stdin.isRaw).toBe(true);
    expect(stdin.readableFlowing).toBe(true);
    expect(stdin.listeners("data")).toEqual([consume]);
  } finally {
    await cleanup();
  }
});

it("keeps the shared reader attached across a governed REPL turn and releases it on exit", async () => {
  const { stdin, stdout, root, args, run, cleanup } = await workerTerminalFixture();
  let screen = "";
  stdout.on("data", (chunk) => { screen += chunk.toString(); });
  const unused = async () => { throw new Error("Unexpected REPL subcommand"); };
  try {
    const repl = codeWorkerRepl(args, { cwd: root, stdin, stdout }, {
      async continueCommand(_args, io) {
        const before = stdin.listeners("data");
        expect(before).toHaveLength(1);
        await run();
        expect(stdin.isRaw).toBe(true);
        expect(stdin.listeners("data")).toEqual(before);
        io.stdout.write(JSON.stringify({ content: "Fixture completed." }));
        return 0;
      },
      statusCommand: unused,
      briefCommand: unused,
      evalCommand: unused,
      proofCommand: unused
    });
    await expect.poll(() => screen).toContain("omega> ");
    stdin.write("Complete the task\r");
    await expect.poll(() => screen).toContain("Fixture completed.\n\nomega> ");
    stdin.write("/exit\r");
    await expect(repl).resolves.toBe(0);
    expect(stdin.isRaw).toBe(false);
    expect(stdin.listenerCount("data")).toBe(0);
  } finally {
    await cleanup();
  }
});

async function workerTerminalFixture() {
  const omegaDir = fileURLToPath(new URL("../../../.omega/", import.meta.url));
  await mkdir(omegaDir, { recursive: true });
  const root = await mkdtemp(join(omegaDir, "worker-reader-"));
  // The worker builds its forge and approver only in a trusted directory.
  const env = { OMEGA_OFFLINE: "1", OMEGA_HOME: join(root, "home") };
  recordDirectoryTrustDecision({ workspaceRoot: root, decision: "trusted", sessionId: "worker-reader-fixture", env: { ...process.env, ...env } });
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode(mode: boolean) { this.isRaw = mode; }
  });
  const stdout = Object.assign(new PassThrough(), { isTTY: true });
  const args = ["--forge-governed", "--forged-tool-store", join(root, "forged-tools.json"), "--no-memory", "--no-adversarial-verify"];
  const provider: ModelProvider = {
    id: "scripted",
    supports: ["text"],
    async generate() { return { content: "Fixture completed." }; }
  };
  return {
    args, root, stdin, stdout,
    run: (terminal?: CodeWorkerApprovalTerminal) => runCodeWorkerChatRuntime({
      args,
      task: "Complete without running a tool.",
      sandboxRoot: root,
      agent: { id: "fixture", name: "Fixture", instructions: "Complete the task.", model: "scripted" },
      provider,
      env,
      ...(terminal !== undefined ? { terminal } : {})
    }),
    async cleanup() {
      stdin.destroy();
      stdout.destroy();
      await rm(root, { recursive: true, force: true });
    }
  };
}
