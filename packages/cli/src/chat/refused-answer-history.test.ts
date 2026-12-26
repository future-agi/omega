/**
 * What stands on the screen, the model knows too: an answer that the check refused is shown, and the next question reaches the model
 * with that answer in the conversation, whether the turn ended or was stopped while Omega worked on it.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall,
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { createLiveTuiController } from "./tui/live-controller.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()!();
});

function folder(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const FIRST = "Made parser.js. Open it in an editor.";
const LAST = "parser.js splits on commas now.";
const ASKED = "which file did you just say you made?";

/** Writes a file, answers, is refused once, and then answers again, or works on until it is stopped. */
class RefusedOnceProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  checks = 0;
  isRepairing = false;
  /** The conversation that came with the next question. */
  conversation: string[] = [];
  constructor(private readonly staysAtWork: boolean) {}

  private response(request: ModelRequest): ModelResponse {
    const text = JSON.stringify(request.messages);
    if (/skeptic|verifier|monitor|critic/u.test(request.agent.id)) {
      this.checks += 1;
      return {
        content:
          this.checks === 1 ? "VERDICT: WRONG\nFLAW: it does not split yet" : "VERDICT: CORRECT",
      };
    }
    if (request.agent.id === "chat-finding-kind") return { content: "KIND: MISSING" };
    if (text.includes(ASKED)) {
      this.conversation = request.messages.map((row) => `${row.role}: ${String(row.content)}`);
      return { content: "parser.js" };
    }
    if (text.includes("[ADVERSARIAL-VERIFY]")) {
      this.isRepairing = true;
      return { content: LAST };
    }
    if (text.includes('"write-1"')) return { content: FIRST };
    const write: ToolCall = {
      id: "write-1",
      name: "file_write",
      arguments: { path: "parser.js", content: "export const parse = (s) => [s];\n" },
    };
    return { content: "", toolCalls: [write] };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    if (this.staysAtWork && this.isRepairing && response.content === LAST) {
      await new Promise((_, reject) => {
        const stop = () => reject(new Error("stopped"));
        if (request.signal?.aborted === true) stop();
        else request.signal?.addEventListener("abort", stop, { once: true });
      });
    }
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

async function chat(provider: ModelProvider) {
  const priorHome = process.env.OMEGA_HOME;
  process.env.OMEGA_HOME = folder("omega-refused-home-");
  cleanup.push(() => {
    if (priorHome === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = priorHome;
  });
  const workspace = folder("omega-refused-ws-");
  const git = (...args: readonly string[]) =>
    execFileSync(
      "git",
      ["-C", workspace, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
      { stdio: "ignore" },
    );
  git("init", "--quiet");
  git("commit", "--allow-empty", "--quiet", "-m", "fixture");
  recordDirectoryTrustDecision({
    workspaceRoot: workspace,
    decision: "trusted",
    sessionId: "s",
    env: process.env,
  });
  const said: string[] = [];
  let settled = 0;
  const controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace, env: { ...process.env, OMEGA_CHAT_VERIFY_RETRIES: "1" } },
    args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
    workspaceRoot: workspace,
  });
  cleanup.push(() => controller.stop());
  await controller.start({
    onMessage: (message) => {
      if (message.role === "assistant" || message.text.startsWith("A second look"))
        said.push(message.text);
    },
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (status) => {
      if ((status as { settledTurn?: boolean }).settledTurn === true) settled += 1;
    },
    onApproval: (request) => {
      void controller.resolveApproval(request.id, "once");
    },
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  });
  controller.setWorkflowMode?.("direct");
  return { controller, said, settled: () => settled };
}

const LINE = "A second look sees this differently: it does not split yet.";
const ROW = `assistant: ${FIRST}\n\n[a check found something in this answer: it does not split yet. Omega went on working after it]`;

describe("an answer that was refused stays in the conversation", () => {
  it("before the last answer, when the turn ended", async () => {
    const provider = new RefusedOnceProvider(false);
    const { controller, said, settled } = await chat(provider);
    controller.submit("Write parser.js: a function that splits a line on commas.");
    await vi.waitFor(() => expect(settled()).toBe(1), { timeout: 30_000 });
    expect(said).toEqual([FIRST, LINE, LAST]);
    controller.submit(ASKED);
    await vi.waitFor(() => expect(provider.conversation).not.toEqual([]), { timeout: 30_000 });
    // The second check passed it, so the model does not hold on to what the first one found.
    const passed = `assistant: ${FIRST}\n\n[Omega went on working after this answer; the later answer was checked and is right]`;
    const from = provider.conversation.indexOf(passed);
    expect(provider.conversation.slice(from, from + 2)).toEqual([passed, `assistant: ${LAST}`]);
    expect(provider.conversation.filter((row) => row.includes(FIRST))).toHaveLength(1);
  }, 60_000);

  it("also when it was stopped while Omega worked on it", async () => {
    const provider = new RefusedOnceProvider(true);
    const { controller, said } = await chat(provider);
    controller.submit("Write parser.js: a function that splits a line on commas.");
    await vi.waitFor(() => expect(provider.isRepairing).toBe(true), { timeout: 30_000 });
    await controller.interrupt();
    expect(said).toEqual([FIRST, LINE]);
    controller.submit(ASKED);
    await vi.waitFor(() => expect(provider.conversation).not.toEqual([]), { timeout: 30_000 });
    expect(provider.conversation).toContain(ROW);
  }, 60_000);
});
