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
import { whereRowGoes } from "./run-rows.js";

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
const notices = (messages: readonly TuiMessage[]) => messages.filter((m) => m.role === "system" && m.text.startsWith("Omega did not save"));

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

  it("a turn whose message held an e-mail address and a card number says so in plain words, in the list of steps only, and no value", async () => {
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

    expect(notices(c.messages).map((m) => [m.text, whereRowGoes(m)])).toEqual([["Omega did not save the e-mail address and the card number.", "note"]]);
    expect(c.messages.map((m) => m.text).join("\n")).not.toMatch(/memory: |pii\.|in 1 write/u);
    expect(JSON.stringify(await memory.list())).not.toContain(EMAIL);
    // Lead ruling 284: the TUI's stored findings keep each value's kind and location, no hash or length of it.
    expect(JSON.stringify(await memory.list())).not.toMatch(/valueHash|valueLength|sha256:/);

    // A turn that masked nothing adds no line.
    controller.submit("Ship the order on Friday.");
    await vi.waitFor(() => expect(settled(c.status)).toBe(2), { timeout: 20_000 });
    expect(notices(c.messages)).toHaveLength(1);
  }, 60_000);

  it("a fact that the person asked for and the model saved: everybody hears what of it was not saved", async () => {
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
    expect(notices(c.messages).map((m) => [m.text, whereRowGoes(m)])).toEqual([["Omega did not save the e-mail address.", "other"]]);
  }, 60_000);

  /** Sends the messages one after the other: the facts that are kept, and the lines about them. */
  async function told(provider: ModelProvider, messages: readonly string[], args: readonly string[] = [], pasted: readonly string[] = []) {
    const memory = new InMemoryMemoryStore();
    const c = collector();
    controller = createLiveTuiController({
      io: { provider, memory, sessionStore: new InMemoryDurableRunStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--brain-dir", brainDir, ...args],
      workspaceRoot
    });
    await controller.start(c.handlers);
    const [first, ...others] = messages;
    if (first === "/mode plan") controller.setPermissionMode!("plan");
    for (const [index, message] of (first === "/mode plan" ? others : messages).entries()) {
      if (pasted.includes(message)) controller.beginsWithPaste!(message);
      controller.submit(message);
      await vi.waitFor(() => expect(settled(c.status)).toBe(index + 1), { timeout: 20_000 });
    }
    const facts = (await memory.list("workspace")).filter(({ tags }) => tags?.includes("user-fact"));
    return {
      facts: facts.map(({ content }) => content),
      lines: c.messages.map(({ text }) => text).filter((text) => /^(?:✓ |Not saved|Plan mode)/u.test(text))
    };
  }

  it("keeps what it is told to remember when the model only answers, once, with one line", async () => {
    const order = "remember that my landlord is Mr Okafor";
    const { facts, lines } = await told(new ScriptedProvider("Noted."), [order, "from now on answer in German", order]);
    expect(facts).toEqual(["my landlord is Mr Okafor", "from now on answer in German"]);
    expect(lines).toEqual([
      expect.stringMatching(/^✓ Saved for this project: my landlord is Mr Okafor\. /u),
      expect.stringMatching(/^✓ Saved for this project: from now on answer in German\. /u),
      expect.stringMatching(/^✓ Already saved for this project: my landlord is Mr Okafor\. /u)
    ]);
  }, 90_000);

  it("adds nothing when the order, or a part of it, was pasted, and when another program sent it", async () => {
    const order = "from now on answer in German";
    const memory = new InMemoryMemoryStore();
    const c = collector();
    controller = createLiveTuiController({
      io: { provider: new ScriptedProvider("Noted."), memory, sessionStore: new InMemoryDurableRunStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--brain-dir", brainDir],
      workspaceRoot
    });
    await controller.start(c.handlers);
    const ways: readonly (() => void)[] = [
      () => { controller!.holdsPasted!(order, [order]); controller!.submit(order); },
      () => { controller!.holdsPasted!(`${order} please`, ["answer in German"]); controller!.submit(`${order} please`); },
      () => { controller!.submitExternal!(`${order}, always`); }
    ];
    for (const [index, send] of ways.entries()) {
      send();
      await vi.waitFor(() => expect(settled(c.status)).toBe(index + 1), { timeout: 20_000 });
    }
    expect((await memory.list("workspace")).filter(({ tags }) => tags?.includes("user-fact"))).toEqual([]);
    // Typed, it is one.
    controller.submit(`${order} again`);
    await vi.waitFor(() => expect(settled(c.status)).toBe(4), { timeout: 20_000 });
    expect((await memory.list("workspace")).filter(({ tags }) => tags?.includes("user-fact"))).toHaveLength(1);
  }, 90_000);

  it("adds nothing when the model saved it, when it was a question, and with --no-learning", async () => {
    const byModel = await told(new RememberProvider("The landlord is Mr Okafor."), ["remember that my landlord is Mr Okafor"]);
    expect(byModel).toEqual({ facts: ["The landlord is Mr Okafor."], lines: [] });
    await controller?.shutdown?.();
    const asked = await told(new ScriptedProvider("Yes."), ["remember when we moved the server?", "do you remember my landlord?"]);
    expect(asked).toEqual({ facts: [], lines: [] });
    await controller?.shutdown?.();
    const mail = "Remember that the office closes at six.";
    const pasted = await told(new ScriptedProvider("Noted."), [mail], [], [mail]);
    expect(pasted).toEqual({ facts: [], lines: [] });
    await controller?.shutdown?.();
    const planned = await told(new ScriptedProvider("Noted."), ["/mode plan", mail]);
    expect(planned).toEqual({ facts: [], lines: ["Plan mode saves nothing. /remember keeps it."] });
    await controller?.shutdown?.();
    const off = await told(new ScriptedProvider("Noted."), ["remember that my landlord is Mr Okafor"], ["--no-learning"]);
    expect(off).toEqual({ facts: [], lines: [] });
  }, 90_000);
});

describe("a turn merged with its automatic continuation", () => {
  it("keeps both runs' masked writes (the R1-memory-c verify's mutant M1)", () => {
    const run = (memoryId: string, kinds: string[]) =>
      ({ messages: [], toolResults: [], learningItems: [], memoriesWritten: [], content: "draft", memoriesMasked: [{ memoryId, fields: ["content"], kinds, optIn: "x" }] }) as unknown as RunOutput;
    const merged = mergeAutomaticContinuationOutput(run("m1", ["pii.email"]), run("m2", ["pii.phone-e164"]));
    expect(merged.memoriesMasked?.map((entry) => entry.memoryId)).toEqual(["m1", "m2"]);
  });
});
