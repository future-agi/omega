import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  maskedMemoryWrite,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type RunOutput
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createLiveTuiController, mergeAutomaticContinuationOutput } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";
import { useOwnOmegaHome } from "../own-omega-home.test-helper.js";

useOwnOmegaHome();

/**
 * The TUI tells the user when a turn's memory writes were masked (lead ruling 193 (1), masking is never silent).
 *
 * The TUI writes the user's messages to memory, and the write gate masks personal data in them by default. At c321bea44
 * nothing read the run's `memoriesMasked`, so the transcript never said so. Now one system line names the kinds and
 * how many writes, never a value; a turn that masked nothing adds none. The built TUI under a PTY is the cloud proof.
 */

const EMAIL = "ada.lovelace@example.com";
const CARD = ["4111", "1111", "1111", "1111"].join(" ");
const SKEPTIC = {
  content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}'
} as const;

/** A scripted provider (no model call): a fixed reply, and a passing verdict for the harness's own checks. */
class ScriptedProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  constructor(private readonly reply: string) {}
  private side(request: ModelRequest): boolean {
    return ["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier"].includes(request.agent.id);
  }
  async generate(request: ModelRequest): Promise<{ content: string }> {
    return this.side(request) ? SKEPTIC : { content: this.reply };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (this.side(request)) {
      yield { kind: "model.stream.completed", response: SKEPTIC };
      return;
    }
    yield { kind: "model.stream.delta", content: this.reply };
    yield { kind: "model.stream.completed", response: { content: this.reply } };
  }
}

/** The scripted model calls the chat's own `remember` tool once with `fact`, then replies `Saved.`. */
class RememberProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  constructor(private readonly fact: string) {}
  private answer(request: ModelRequest): ModelResponse {
    if (["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier"].includes(request.agent.id)) return SKEPTIC;
    const called = request.messages.some((message) => message.role === "tool");
    return !called && (request.tools ?? []).some((tool) => tool.name === "remember")
      ? { content: "", toolCalls: [{ id: "call-remember", name: "remember", arguments: { fact: this.fact } }] }
      : { content: "Saved." };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.answer(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.answer(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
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
    onExit: () => {}
  };
  return { handlers, messages, status };
}

const settled = (status: readonly Partial<TuiStatus>[]) => status.filter((item) => item.settledTurn === true).length;
const notices = (messages: readonly TuiMessage[]) => messages.filter((m) => m.role === "system" && m.text.startsWith("memory: masked"));

describe("the TUI transcript and masked memory writes", () => {
  let workspaceRoot: string;
  let brainDir: string;
  let controller: ChatTuiController | undefined;
  beforeEach(async () => {
    workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-tui-masked-"));
    execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
    brainDir = await mkdtemp(path.join(tmpdir(), "omega-tui-masked-brain-"));
  });
  afterEach(async () => {
    if (controller?.shutdown !== undefined) await controller.shutdown();
    else controller?.stop();
    controller = undefined;
    await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    await rm(brainDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  it("a turn whose message held an e-mail address and a card number adds one line: the kinds and the count, no value", async () => {
    const memory = new InMemoryMemoryStore();
    const c = collector();
    controller = createLiveTuiController({
      io: { provider: new ScriptedProvider("Noted."), memory, sessionStore: new InMemoryDurableRunStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--brain-dir", brainDir],
      workspaceRoot
    });
    await controller.start(c.handlers);
    controller.submit(`Bill ${EMAIL}, card ${CARD}.`);
    await vi.waitFor(() => expect(settled(c.status)).toBe(1), { timeout: 20_000 });

    expect(notices(c.messages).map((m) => m.text)).toEqual(["memory: masked pii.email, pii.credit-card in 1 write"]);
    expect(JSON.stringify(await memory.list())).not.toContain(EMAIL);
    // Lead ruling 284: the TUI's stored findings keep each value's kind and location, no hash or length of it.
    expect(JSON.stringify(await memory.list())).not.toMatch(/valueHash|valueLength|sha256:/);

    // A turn that masked nothing adds no line.
    controller.submit("Ship the order on Friday.");
    await vi.waitFor(() => expect(settled(c.status)).toBe(2), { timeout: 20_000 });
    expect(notices(c.messages)).toHaveLength(1);
  }, 60_000);

  it("a fact the model stores with the chat's remember tool adds the line too (at 2ac5a1da1 the TUI said nothing)", async () => {
    const memory = new InMemoryMemoryStore();
    const c = collector();
    controller = createLiveTuiController({
      io: { provider: new RememberProvider(`The user's billing contact is ${EMAIL}`), memory, sessionStore: new InMemoryDurableRunStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--brain-dir", brainDir],
      workspaceRoot
    });
    await controller.start(c.handlers);
    controller.submit("Please remember my billing contact.");
    await vi.waitFor(() => expect(settled(c.status)).toBe(1), { timeout: 20_000 });

    const masked = (await memory.list()).filter((record) => maskedMemoryWrite(record) !== undefined);
    expect(masked.map((record) => record.content)).toEqual(["The user's billing contact is [REDACTED:pii.email]"]);
    expect(notices(c.messages).map((m) => m.text)).toEqual(["memory: masked pii.email in 1 write"]);
  }, 60_000);
});

describe("a turn merged with its automatic continuation", () => {
  it("keeps both runs' masked writes (the R1-memory-c verify's mutant M1)", () => {
    const run = (memoryId: string, kinds: string[]) =>
      ({ messages: [], toolResults: [], learningItems: [], memoriesWritten: [], content: "draft", memoriesMasked: [{ memoryId, fields: ["content"], kinds, optIn: "x" }] }) as unknown as RunOutput;
    const merged = mergeAutomaticContinuationOutput(run("m1", ["pii.email"]), run("m2", ["pii.phone-e164"]));
    expect(merged.memoriesMasked?.map((entry) => entry.memoryId)).toEqual(["m1", "m2"]);
  });
});
