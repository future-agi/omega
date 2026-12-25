/** A remembered fact that belongs to a message of the full-screen chat reaches the model once in the whole request. */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileMemoryStore,
  InMemoryDurableRunStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHAT_AGENT_ID } from "../agent-runtime.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

const PROJECT = "facts";
const HEADING = "Known facts about the user";
const FACTS = ["The deploy server is called heron.", "The deploy server heron stands in Oslo."];

class Scripted implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  /** Asks for the same tool call until the run starts fresh, and waits for this before each answer. */
  stuck: ((request: ModelRequest) => Promise<void>) | undefined;
  constructor(readonly keepsTurnHints = false) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push({ ...request, messages: [...request.messages] });
    if (this.stuck === undefined || request.agent.id !== CHAT_AGENT_ID)
      return { content: "Noted." };
    await this.stuck(request);
    if (this.stuck === undefined || this.requests.length > 20) return { content: "Noted." };
    const id = `read_${this.requests.length}`;
    return { content: "", toolCalls: [{ id, name: "file_read", arguments: { path: "log.txt" } }] };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    yield { kind: "model.stream.delta", content: "Noted." };
    yield { kind: "model.stream.completed", response };
  }
}
const textOf = (request: ModelRequest): string =>
  request.messages
    .map(({ content }) => (typeof content === "string" ? content : JSON.stringify(content)))
    .join("\n");
const times = (text: string, part: string): number => text.split(part).length - 1;

describe("a remembered fact in the full-screen chat", () => {
  let root: string;
  let workspace: string;
  let controller: ChatTuiController | undefined;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "omega-fact-once-"));
    workspace = path.join(root, "workspace");
    await mkdir(workspace);
    await mkdir(path.join(root, "home"));
    execFileSync("git", ["-C", workspace, "init", "--quiet"], { stdio: "ignore" });
    vi.stubEnv("HOME", path.join(root, "home"));
    vi.stubEnv("OMEGA_HOME", path.join(root, "omega-home"));
    vi.stubEnv("OMEGA_BRAIN_DIR", path.join(root, "brain"));
  });
  afterEach(async () => {
    if (controller?.shutdown !== undefined) await controller.shutdown();
    else controller?.stop();
    controller = undefined;
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  async function start(provider: Scripted, args: readonly string[] = []) {
    const memory = new FileMemoryStore(path.join(root, "memory.json"), { encryption: false });
    for (const content of FACTS)
      await memory.put({
        scope: "workspace",
        workspaceId: PROJECT,
        agentId: CHAT_AGENT_ID,
        content,
        tags: ["user-fact"],
        importance: 0.9,
        metadata: { sessionId: "an-earlier-chat" },
      });
    const messages: TuiMessage[] = [];
    const status: Partial<TuiStatus>[] = [];
    const handlers: TuiEventHandlers = {
      onMessage: (message) => messages.push(message),
      onStatus: (next) => status.push(next),
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onApproval: () => {},
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
    };
    const chat = createLiveTuiController({
      io: { provider, memory, sessionStore: new InMemoryDurableRunStore(), workspace },
      args: ["--model", "fixture", "--session", "facts", "--project", PROJECT, ...args],
      workspaceRoot: workspace,
    });
    controller = chat;
    await chat.start(handlers);
    const ask = async (text: string): Promise<void> => {
      const settled = () => status.filter((next) => next.settledTurn === true).length;
      const before = settled();
      chat.submit(text);
      await vi.waitFor(() => expect(settled()).toBeGreaterThan(before), { timeout: 30_000 });
    };
    return { ask, messages, memory };
  }

  it.each([
    ["composes its prompt for each turn", false],
    ["keeps one prompt for the chat", true],
  ])(
    "is sent once on a route that %s",
    async (_route, hints) => {
      const provider = new Scripted(hints);
      const { ask, messages } = await start(provider);
      for (const question of [
        "What is the deploy server called?",
        "And where does the deploy server stand?",
      ]) {
        await ask(question);
        const request = provider.requests.filter(({ agent }) => agent.id === CHAT_AGENT_ID).at(-1)!;
        const text = textOf(request);
        expect(FACTS.map((fact) => times(text, fact))).toEqual([1, 1]);
        expect(text).not.toContain(HEADING);
        expect(text).toContain(question);
      }
      // The chat still says how many facts it found.
      const chips = messages.filter(({ id }) => id.startsWith("mem-")).map(({ text }) => text);
      expect(chips[0]).toContain("recalled 2 things I remember about you");
    },
    90_000,
  );

  it.each(
    [false, true].flatMap((pinned) =>
      [false, true].flatMap((hints) => [false, true].map((erased) => ({ pinned, hints, erased }))),
    ),
  )(
    "is as it was when a stuck run starts fresh, unless /forget erased it (file pinned: $pinned, hints kept: $hints, erased: $erased)",
    async ({ pinned, hints, erased }) => {
      const provider = new Scripted(hints);
      const { ask, memory, messages } = await start(provider);
      if (pinned) {
        // With a file in the prompt the memory found for a message stands in front of that message.
        await writeFile(path.join(workspace, "ports.md"), "The proxy listens on port 8443.\n");
        controller!.dispatchSlash!("/add ports.md");
        await vi.waitFor(() =>
          expect(messages.some(({ text }) => text.includes("ports.md"))).toBe(true),
        );
        await ask("Which port does the proxy use?");
        provider.requests.length = 0;
      }
      const search = vi.spyOn(memory, "search");
      const searches: number[] = [];
      provider.stuck = async (request) => {
        searches.push(search.mock.calls.length);
        if (textOf(request).includes("[FRESH-START")) provider.stuck = undefined;
        else if (erased && searches.length === 1) await controller!.forgetUserFact!(FACTS[0]!);
      };
      await ask("What is the deploy server called?");
      const [first, fresh] = [provider.requests[0]!, provider.requests[searches.length - 1]!].map(
        textOf,
      );
      expect(fresh).toContain("[FRESH-START");
      const placement = provider.requests[0]!.agent.memory?.recallPlacement;
      expect(placement).toBe(hints ? "hint" : pinned ? "turn" : undefined);
      for (const text of [first, fresh]) expect(text).not.toContain(HEADING);
      expect(FACTS.map((fact) => times(first!, fact))).toEqual([1, 1]);
      expect(FACTS.map((fact) => times(fresh!, fact))).toEqual([erased ? 0 : 1, 1]);
      if (!erased) expect(searches.at(-1)).toBe(searches[0]); // memory is not searched again
    },
    90_000,
  );

  it("still reaches a team, whose members have no memory of their own", async () => {
    const provider = new Scripted();
    const { ask } = await start(provider, ["--society-auto"]);
    await ask("Compare three independent options for the deploy server heron.");
    const team = provider.requests.filter(({ agent }) => agent.id !== CHAT_AGENT_ID).map(textOf);
    const told = team.filter((text) => text.includes(HEADING));
    expect(told.length).toBeGreaterThan(0);
    for (const fact of FACTS) expect(told.some((text) => text.includes(fact))).toBe(true);
  }, 90_000);
});
