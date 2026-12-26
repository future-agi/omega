/**
 * TUI-RR F14 — "a successful edit turn ends 'Message failed: Adversarial verification rejected…'".
 *
 * The chat's adversarial skeptic is armed on every interactive TUI turn. It re-drove a finished edit
 * three times and then failed the turn, so the operator saw "Message failed" while the file edit sat
 * on disk. These tests drive the REAL live controller with a skeptic that refutes everything: the
 * edit turn must deliver its answer plus one caveat line, and a read-only turn must never reach the
 * skeptic at all.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

const SKEPTIC_ID = "chat-model-skeptic-verifier";
const FLAW = "the new line in notes.txt is never exercised by a test.";

/** Main agent: one tool call (`toolName`), then an answer. The skeptic: always WRONG. */
class RefutingSkepticProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  skepticCalls = 0;
  toolAnswers: string[] = [];

  constructor(
    private readonly toolName: "file_write" | "file_read" | "shell" | undefined,
    private readonly answer: string,
    private readonly toolArguments?: { readonly command: string },
  ) {}

  private respond(request: ModelRequest): ModelResponse {
    if (request.agent.id === SKEPTIC_ID) {
      this.skepticCalls += 1;
      return { content: `VERDICT: WRONG\nFLAW: ${FLAW}` };
    }
    if (request.agent.id === "chat-finding-kind") return { content: "KIND: MISSING" };
    const offersTool = this.toolName !== undefined && request.tools.some((tool) => tool.name === this.toolName);
    this.toolAnswers = request.messages.filter((message) => message.role === "tool").map((message) => JSON.stringify(message.content));
    const toolSettled = this.toolAnswers.length > 0;
    if (offersTool && !toolSettled) {
      const args = this.toolName === "file_write"
        ? { path: "notes.txt", content: "hello from the fixture\n" }
        : { path: "README.md" };
      return { content: "", toolCalls: [{ id: `${this.toolName}-1`, name: this.toolName!, arguments: this.toolArguments ?? args }] };
    }
    return { content: this.answer };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (typeof response.content === "string" && response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }
}

function collector(): { handlers: TuiEventHandlers; messages: TuiMessage[]; status: Partial<TuiStatus>[] } {
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (m) => messages.push(m),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (s) => status.push(s),
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
  return { handlers, messages, status };
}

async function createGitTestWorkspace(prefix: string): Promise<string> {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), prefix));
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  execFileSync("git", ["-C", workspaceRoot, "config", "user.email", "tui-test@example.invalid"], { stdio: "ignore" });
  execFileSync("git", ["-C", workspaceRoot, "config", "user.name", "TUI test"], { stdio: "ignore" });
  execFileSync("git", ["-C", workspaceRoot, "commit", "--allow-empty", "--quiet", "-m", "test fixture"], { stdio: "ignore" });
  return workspaceRoot;
}

const started: { controller: ChatTuiController; workspaceRoot: string }[] = [];

afterEach(async () => {
  while (started.length > 0) {
    const entry = started.pop()!;
    if (entry.controller.shutdown !== undefined) {
      await entry.controller.shutdown();
    } else {
      entry.controller.stop();
    }
    await rm(entry.workspaceRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

/** Edits a file, then answers; the skeptic's call never answers and ends only when its signal aborts. */
class HangingSkepticProvider extends RefutingSkepticProvider {
  skepticSignal: AbortSignal | undefined;
  callsAfterAbort = 0;

  constructor() {
    super("file_write", "Added the line to notes.txt.");
  }

  override async generate(request: ModelRequest): Promise<ModelResponse> {
    if (this.skepticSignal?.aborted === true) this.callsAfterAbort += 1;
    if (request.agent.id !== SKEPTIC_ID) return super.generate(request);
    this.skepticCalls += 1;
    this.skepticSignal = request.signal ?? new AbortController().signal;
    return new Promise((_resolve, reject) => {
      this.skepticSignal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  }

  override async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (this.skepticSignal?.aborted === true) this.callsAfterAbort += 1;
    yield* super.stream(request);
  }
}

/** Each answer is looked at, as an operator can set it (look-verdict.ts). */
const EACH_ANSWER = { OMEGA_CHAT_VERIFY_RETRIES: "1" };

async function startTurn(provider: RefutingSkepticProvider, prompt: string, looks: Record<string, string> = EACH_ANSWER) {
  const workspaceRoot = await createGitTestWorkspace("omega-tui-verifier-");
  const c = collector();
  const controller = createLiveTuiController({
    io: {
      provider,
      memory: new InMemoryMemoryStore(),
      workspace: workspaceRoot,
      env: { ...looks, OMEGA_SOURCE_DIVERSITY_GATE: "0", OMEGA_ANSWER_CONTRACT_AUDIT: "0" },
    },
    args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
    workspaceRoot,
  });
  started.push({ controller, workspaceRoot });
  c.handlers.onApproval = (request) => { controller.resolveApproval(request.id, "once"); };
  await controller.start(c.handlers);
  controller.setWorkflowMode?.("direct");
  if (prompt.startsWith("/")) controller.dispatchSlash!(prompt);
  else controller.submit(prompt);
  return { c, workspaceRoot, controller };
}

async function runOneTurn(provider: RefutingSkepticProvider, prompt: string, looks?: Record<string, string>) {
  const { c, workspaceRoot } = await startTurn(provider, prompt, looks);
  await vi.waitFor(() => {
    expect(c.status.some((status) => status.settledTurn === true)).toBe(true);
  }, { timeout: 20_000 });
  return { c, workspaceRoot };
}

describe("TUI turns and the interactive adversarial verifier", () => {
  it("asks nobody about the answer to an ordinary message, and looks when asked and in the round of a goal", async () => {
    const played = async (prompt: string) => {
      const provider = new RefutingSkepticProvider("file_write", "Added the line to notes.txt.");
      const { c, workspaceRoot } = await runOneTurn(provider, prompt, {});
      expect(await readFile(path.join(workspaceRoot, "notes.txt"), "utf8")).toBe("hello from the fixture\n");
      return { looks: provider.skepticCalls, text: c.messages.map((message) => message.text).join("\n") };
    };
    const ordinary = await played("add a hello line to notes.txt");
    expect(ordinary.looks).toBe(0);
    expect(ordinary.text).toContain("Added the line to notes.txt.");
    expect(ordinary.text).not.toMatch(/independent check|Not verified|second look/u);
    expect((await played("add a hello line to notes.txt and double-check it")).looks).toBeGreaterThan(0);
    expect((await played("/goal run add a hello line to notes.txt --max-iterations 1")).looks).toBeGreaterThan(0);
  }, 90_000);

  it("a goal whose look cannot be done pauses with one sentence and starts no other round until /goal resume", async () => {
    class NobodyLooks extends RefutingSkepticProvider {
      rounds = 0;
      canLook = false;
      override async generate(request: ModelRequest): Promise<ModelResponse> {
        if (request.agent.id !== SKEPTIC_ID) return super.generate(request);
        this.skepticCalls += 1;
        if (!this.canLook) throw new Error("the model does not answer");
        return { content: "VERDICT: CORRECT" };
      }
      override async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
        if (request.agent.id === SKEPTIC_ID) {
          yield { kind: "model.stream.completed", response: await this.generate(request) };
          return;
        }
        if (JSON.stringify(request.messages.at(-1)?.content).includes("autonomous iteration")) this.rounds += 1;
        yield* super.stream(request);
      }
    }
    const provider = new NobodyLooks("file_write", "Added the line to notes.txt.\n[[goal-met]]");
    const { c, controller } = await startTurn(provider, "/goal run add a hello line to notes.txt", {});
    const lines = () => c.messages.filter(({ role }) => role === "system").map(({ text }) => text);
    const PAUSE = "The goal looks reached, but nobody could check it: the model did not answer. /goal resume goes on.";
    await vi.waitFor(() => expect(lines()).toContain(PAUSE), { timeout: 30_000 });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(provider.rounds).toBe(1);
    provider.canLook = true;
    controller.dispatchSlash!("/goal resume");
    await vi.waitFor(() => expect(lines().join("\n")).toContain("objective met after 2 iterations"), { timeout: 30_000 });
    expect(lines().filter((line) => line === PAUSE)).toHaveLength(1);
    controller.dispatchSlash!("/goal resume");
    expect(lines().at(-1)).toBe("No goal is paused. /goal run <objective> starts one.");
    // The screen begins a run, with a clock, for each row whose id says that a goal starts.
    expect(c.messages.at(-1)?.id).toMatch(/^goal-status-/u);
    expect(c.messages.filter(({ id }) => id.startsWith("goal-start-"))).toHaveLength(2);
  }, 90_000);

  it("delivers a finished edit with one caveat line instead of 'Message failed'", async () => {
    const provider = new RefutingSkepticProvider("file_write", "Added the line to notes.txt.");
    const { c, workspaceRoot } = await runOneTurn(provider, "add a hello line to notes.txt");

    const transcript = c.messages.map((message) => `${message.role}: ${message.text}`).join("\n");
    // The work happened ...
    expect(await readFile(path.join(workspaceRoot, "notes.txt"), "utf8")).toBe("hello from the fixture\n");
    // ... and the turn says so, instead of failing after the fact.
    expect(transcript).not.toContain("Message failed");
    expect(transcript).not.toContain("Adversarial verification rejected");
    const answerIndex = c.messages.findIndex((message) =>
      message.role === "assistant" && message.text.includes("Added the line to notes.txt."));
    expect(answerIndex, transcript).toBeGreaterThanOrEqual(0);
    const caveats = c.messages.filter((message) =>
      message.role === "system" && message.text.startsWith("Still open:"));
    expect(caveats, transcript).toHaveLength(1);
    expect(caveats[0]!.text).toContain(FLAW);
    expect(c.messages.indexOf(caveats[0]!)).toBeGreaterThan(answerIndex);
    // Initial check, one regular repair, and two continuations on refutation.
    expect(provider.skepticCalls).toBe(4);
  }, 60_000);

  it("never consults the skeptic for a read-only turn", async () => {
    const provider = new RefutingSkepticProvider("file_read", "The README is empty.");
    const { c } = await runOneTurn(provider, "fix my understanding: what does README.md say?");

    const transcript = c.messages.map((message) => `${message.role}: ${message.text}`).join("\n");
    expect(provider.skepticCalls).toBe(0);
    expect(transcript).toContain("The README is empty.");
    expect(transcript).not.toContain("could not confirm");
    expect(transcript).not.toContain("Message failed");
  }, 60_000);

  it("never consults the skeptic after a command that only looked something up", async () => {
    const looked = new RefutingSkepticProvider("shell", "It has 9 words.", { command: "echo 9" });
    const { c } = await runOneTurn(looked, "count the words in notes.txt");
    expect(looked.toolAnswers.join("")).toContain("9");
    expect(looked.skepticCalls).toBe(0);
    expect(c.messages.some((message) => message.role === "assistant" && message.text.includes("It has 9 words."))).toBe(true);

    const changed = new RefutingSkepticProvider("shell", "Made the file.", { command: "echo 9 > made.txt" });
    const { workspaceRoot } = await runOneTurn(changed, "count the words in notes.txt and write them to made.txt");
    expect(await readFile(path.join(workspaceRoot, "made.txt"), "utf8")).toBe("9\n");
    expect(changed.skepticCalls).toBeGreaterThan(0);
  }, 60_000);

  it("stops the skeptic's model call when the user interrupts the turn", async () => {
    const provider = new HangingSkepticProvider();
    const { c, controller } = await startTurn(provider, "add a hello line to notes.txt");
    await vi.waitFor(() => expect(provider.skepticCalls).toBe(1), { timeout: 20_000 });

    await controller.interrupt();
    await vi.waitFor(() => expect(provider.skepticSignal?.aborted).toBe(true), { timeout: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 300));

    // Nothing is asked after the stop: no repair round and no second check.
    expect([provider.skepticCalls, provider.callsAfterAbort]).toEqual([1, 0]);
    expect(c.messages.map((message) => message.text).join("\n")).not.toContain("independent check");
  }, 60_000);
});
