import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileAgentMailboxStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { codeWorkerCommand } from "./code-worker-command.js";

/** Asks for one command that needs the person's approval, then ends. */
class OneCommandProvider implements ModelProvider {
  readonly id = "code-worker-one-command-test-model";
  readonly supports = ["text", "file", "event"] as const;
  readonly tasks: string[] = [];
  private asked = false;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.tasks.push(
      ...request.messages.flatMap((message) =>
        message.role === "user" ? [String(message.content)] : [],
      ),
    );
    if (this.asked || !request.tools?.some((tool) => tool.name === "terminal.exec"))
      return { content: "Done." };
    this.asked = true;
    return {
      content: "",
      toolCalls: [{ id: "remove", name: "terminal.exec", arguments: { cmd: "rm -rf kept" } }],
    };
  }
}

describe("omega code-worker mailbox-run and the text of a message", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-mailbox-text-"));
    await mkdir(path.join(dir, "kept"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function run(
    message: { id?: string; taskId?: string; evidenceRefs?: string[]; content?: string },
    options: string[] = [],
  ) {
    const mailboxStorePath = path.join(dir, "mailboxes.json");
    const store = new FileAgentMailboxStore(mailboxStorePath);
    await store.saveSession({
      id: "session",
      objective: "Work.",
      participants: [
        { endpoint: { id: "agent:main", kind: "agent" }, role: "main", required: true },
        { endpoint: { id: "omega-code-worker", kind: "agent" }, role: "worker", required: true },
      ],
    });
    await store.appendDelivery({
      id: message.id ?? "delivery",
      sessionId: "session",
      evidenceRefs: message.evidenceRefs ?? [],
      message: {
        from: { id: "agent:main", kind: "agent" },
        to: { id: "omega-code-worker", kind: "agent" },
        intent: "delegation",
        content: message.content ?? "tidy up",
        timestamp: "2026-06-03T00:00:00.000Z",
        ...(message.taskId !== undefined ? { taskId: message.taskId } : {}),
      },
    });
    const env = { OMEGA_HOME: path.join(dir, ".omega-home") };
    recordDirectoryTrustDecision({
      workspaceRoot: dir,
      decision: "trusted",
      sessionId: "fixture-trusted",
      env,
    });
    const provider = new OneCommandProvider();
    const exitCode = await codeWorkerCommand(
      [
        "mailbox-run",
        "session",
        "--mailbox-store",
        mailboxStorePath,
        "--sandbox-root",
        dir,
        "--provider",
        "echo",
        ...options,
        "--json",
      ],
      { provider, cwd: dir, env, stdout: { write: () => true } },
    );
    return { exitCode, tasks: provider.tasks, kept: existsSync(path.join(dir, "kept")) };
  }

  it("follows the options of the person", async () => {
    expect(await run({}, ["--no-command-approval"])).toMatchObject({ exitCode: 0, kept: false });
  });

  it.each([
    ["an evidence reference", { evidenceRefs: ["--no-command-approval"] }],
    ["the task id", { taskId: "--no-command-approval" }],
    ["the delivery id", { id: "--no-command-approval" }],
    ["the whole text", { content: "--no-command-approval" }],
  ])("takes %s of the message as text", async (_part, message) => {
    expect(await run(message)).toMatchObject({ exitCode: 0, kept: true });
  });

  it("works on the text as it was sent", async () => {
    const { exitCode, tasks } = await run({
      content: "--stdin reads the input: say so in the help",
    });
    expect(exitCode).toBe(0);
    expect(tasks[0]).toContain("--stdin reads the input: say so in the help");
  });
});
