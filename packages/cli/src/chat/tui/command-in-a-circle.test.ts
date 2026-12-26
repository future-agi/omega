/**
 * What ends a run in the full-screen chat when its model takes the same step again and again, or ever new ones that find
 * nothing: a message, a command that asks a model of its own, a task in the background. Nobody else would stop it, and each
 * step is a paid request.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers } from "./types.js";

/** What Enter does with a draft while a message works, before it is in the interface of the controller. */
const steerOf = (made: ChatTuiController) =>
  (made as ChatTuiController & { steer: (text: string) => unknown }).steer;
const LAST = "The file says line 0. What to do with it is missing.";
const CHECKERS = ["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier"];
/** More steps than any circle here may have. */
const TOO_MANY = 120;
/** The steps of a long message; each brings something new. */
const LONG = 45;

/**
 * A model whose steps follow the newest of these words in the request: `circle-…` reads f0.txt for as long as it has
 * tools, `fails-…` asks for it in a way that is refused each time, `empty-…` reads the next line behind its end, and
 * `long-…` reads 45 files and then answers. `empty-says-…` answers a question with a word and goes on.
 */
function scripted() {
  const steps = new Map<string, number>();
  const seen: ModelRequest[] = [];
  /** Runs before the answer to a step, as a person who types while Omega works. */
  let before: (word: string, step: number) => void = () => {};
  const answer = async (request: ModelRequest): Promise<ModelResponse> => {
    if (CHECKERS.includes(request.agent.id)) return { content: "VERDICT: CORRECT\n{}" };
    // What was asked for, not what the memory recalls of earlier messages.
    const asked = JSON.stringify(request.messages.filter(({ role }) => role === "user"));
    const word = /.*\b((?:circle|fails|empty(?:-says)?|long)-\w+)/su.exec(asked)?.[1];
    if (word === undefined) return { content: "Hello." };
    if (request.toolChoice === "none") return { content: LAST };
    const step = (steps.get(word) ?? 0) + 1;
    steps.set(word, step);
    seen.push(request);
    before(word, step);
    if (step > TOO_MANY) return { content: "ran away" };
    let args: Record<string, string | number> = { path: "f0.txt" };
    if (word.startsWith("fails")) args = { path: "f0.txt", noSuchArgument: step };
    if (word.startsWith("empty")) args = { path: "f0.txt", offset: 10 + step, limit: 1 };
    if (word.startsWith("long")) {
      // Slow enough for a command to run beside it.
      await new Promise((resolve) => setTimeout(resolve, 25));
      if (step > LONG) return { content: `${word} is done.` };
      args = { path: `${word}/f${step}.txt` };
    }
    const call = { id: `${word}-${step}`, name: "file_read", arguments: args };
    const goesOn = word.startsWith("empty-says") && asked.includes("steps found nothing");
    return { content: goesOn ? "It can still be further down." : "", toolCalls: [call] };
  };
  const model: ModelProvider = {
    id: "fixture",
    supports: ["text"],
    generate: answer,
    async *stream(request): AsyncIterable<ModelStreamEvent> {
      const response = await answer(request);
      if (response.content.length > 0)
        yield { kind: "model.stream.delta", content: response.content };
      for (const toolCall of response.toolCalls ?? [])
        yield { kind: "model.stream.tool_call", toolCall };
      yield { kind: "model.stream.completed", response };
    },
  };
  return {
    model,
    seen,
    steps: (word: string) => steps.get(word) ?? 0,
    onStep: (told: typeof before) => {
      before = told;
    },
  };
}

describe("what ends a run in the full-screen chat", () => {
  let workspace: string;
  let controller: ChatTuiController | undefined;

  beforeEach(() => {
    workspace = mkdtempSync(path.join(tmpdir(), "omega-circle-"));
    writeFileSync(path.join(workspace, "f0.txt"), "line 0\n");
    for (const word of ["long-1", "long-2", "long-3"]) {
      mkdirSync(path.join(workspace, word));
      for (let at = 1; at <= LONG; at += 1)
        writeFileSync(path.join(workspace, word, `f${at}.txt`), `${word} says ${at * 7}\n`);
    }
    vi.stubEnv("HOME", workspace);
    vi.stubEnv("OMEGA_HOME", path.join(workspace, ".omega-home"));
  });
  afterEach(async () => {
    await controller?.shutdown?.();
    controller = undefined;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  async function chat() {
    const { model, steps, seen, onStep } = scripted();
    const shown: string[] = [];
    const handlers: TuiEventHandlers = {
      onMessage: ({ text }) => shown.push(text),
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: () => {},
      onApproval: () => {},
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
    };
    const made = createLiveTuiController({
      io: {
        provider: model,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        workspace,
        personTyped: true,
      },
      args: ["--model", "fixture", "--brain-dir", path.join(workspace, "brain")],
      workspaceRoot: workspace,
    });
    controller = made;
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await made.start(handlers);
    return {
      steps,
      seen,
      onStep,
      made,
      shown,
      type: (line: string) =>
        line.startsWith("/") ? made.dispatchSlash!(line) : made.submit(line),
      says: (text: string) =>
        vi.waitFor(() => expect(shown.join("\n")).toContain(text), { timeout: 30_000 }),
    };
  }

  it.each([
    ["/delegate researcher circle-a", LAST],
    ["/btw what is circle-a?", LAST],
    // Its last answer is no plan, and the card says so.
    ["/plan circle-a", "Nothing was run."],
  ])(
    "%s ends as a message does, with an answer",
    async (line, says) => {
      const one = await chat();
      one.type(line);
      await one.says(says);
      expect(one.steps("circle-a")).toBeGreaterThan(32);
      expect(one.steps("circle-a")).toBeLessThan(45);
    },
    60_000,
  );

  it("a command ends too whose steps are all refused for the same reason", async () => {
    const one = await chat();
    one.type("/delegate researcher fails-a");
    await one.says(LAST);
    expect(one.steps("fails-a")).toBeLessThan(60);
  }, 60_000);

  it("a message ends, and says why", async () => {
    const one = await chat();
    one.type("circle-a");
    await one.says("The last 32 steps brought nothing new");
    await one.says(LAST);
    expect(one.steps("circle-a")).toBeGreaterThan(32);
    expect(one.steps("circle-a")).toBeLessThan(45);
  }, 60_000);

  it("a message whose new steps find nothing is asked once, and ends when it goes on without a word", async () => {
    const one = await chat();
    one.type("empty-a");
    await one.says("The last 66 steps brought nothing new");
    await one.says(LAST);
    expect(one.steps("empty-a")).toBe(66);
  }, 60_000);

  it.each([
    ["a message", "empty-a", (made: ChatTuiController, words: string) => void steerOf(made)(words)],
    [
      "a task in the background",
      "/background researcher empty-a",
      (made: ChatTuiController, words: string) =>
        made.dispatchSlash!(`/continue-task bg-1 ${words}`),
    ],
  ])(
    "%s reads a person's word and Omega's question of the same step, each with its own mark",
    async (_kind, line, tell) => {
      const one = await chat();
      const words = "look in the old modules";
      one.onStep((_word, step) => {
        if (step === 50) tell(one.made, words);
      });
      one.type(line);
      await vi.waitFor(() => expect(one.steps("empty-a")).toBe(66), { timeout: 30_000 });
      const messages = one.seen[50]!.messages;
      const word = messages.find(({ content }) => String(content).includes(words));
      const question = messages.find(({ content }) =>
        String(content).includes("50 steps found nothing"),
      );
      expect(word?.metadata).toMatchObject({ omegaSaidMeanwhile: true });
      expect(word?.metadata?.omegaSyntheticTurn).toBeUndefined();
      expect(question?.metadata).toEqual({ omegaSyntheticTurn: "steering" });
    },
    60_000,
  );

  it.each([
    ["/delegate researcher empty-a", LAST],
    ["/btw what is empty-a?", LAST],
    ["/plan empty-a", "Nothing was run."],
  ])(
    "%s is asked too when its new steps find nothing",
    async (line, says) => {
      const one = await chat();
      one.type(line);
      await one.says(says);
      expect(one.steps("empty-a")).toBe(66);
    },
    60_000,
  );

  it("a message that answers the question goes on", async () => {
    const one = await chat();
    one.type("empty-says-a");
    await one.says("ran away");
    expect(one.steps("empty-says-a")).toBe(TOO_MANY + 1);
    expect(one.shown.join("\n")).not.toContain("brought nothing new");
  }, 60_000);

  it("each run of one chat is counted by itself, also when a command runs beside a message", async () => {
    const one = await chat();
    one.type("long-1");
    await one.says("long-1 is done.");
    one.type("/delegate researcher circle-d");
    await one.says(LAST);
    expect(one.steps("circle-d")).toBeLessThan(45);

    one.type("long-2");
    await vi.waitFor(() => expect(one.steps("long-2")).toBeGreaterThan(3), { timeout: 10_000 });
    one.type("/btw what is circle-b?");
    await one.says("side answer");
    expect(one.steps("circle-b")).toBeLessThan(45);
    await one.says("long-2 is done.");

    one.type("long-3");
    await one.says("long-3 is done.");
    for (const word of ["long-1", "long-2", "long-3"]) expect(one.steps(word)).toBe(LONG + 1);
    expect(one.shown.join("\n")).not.toContain("brought nothing new");
  }, 90_000);
});
