/**
 * What ends a run in the full-screen chat when its model takes the same step again and again. A message has a watch of its
 * own and no number of steps; a command that asks a model of its own has none, and core ends it. Nobody else would stop it,
 * and each step is a paid request.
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

const LAST = "The file says line 0. What to do with it is missing.";
const CHECKERS = ["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier"];
/** More steps than any circle here may have. */
const TOO_MANY = 120;
/** The steps of a long message; each brings something new. */
const LONG = 45;

/**
 * A model whose steps follow the newest of these words in the request: `circle-…` reads f0.txt for as long as it has
 * tools, `lines-…` another line of it each time, and `long-…` reads 45 files and then answers.
 */
function scripted() {
  const steps = new Map<string, number>();
  const answer = async (request: ModelRequest): Promise<ModelResponse> => {
    if (CHECKERS.includes(request.agent.id)) return { content: "VERDICT: CORRECT\n{}" };
    // What was asked for, not what the memory recalls of earlier messages.
    const asked = JSON.stringify(request.messages.filter(({ role }) => role === "user"));
    const word = /.*\b((?:circle|lines|long)-\w+)/su.exec(asked)?.[1];
    if (word === undefined) return { content: "Hello." };
    if (request.toolChoice === "none") return { content: LAST };
    const step = (steps.get(word) ?? 0) + 1;
    steps.set(word, step);
    if (step > TOO_MANY) return { content: "ran away" };
    let args: Record<string, string | number> = { path: "f0.txt" };
    if (word.startsWith("lines")) args = { path: "f0.txt", startLine: 10 + step };
    if (word.startsWith("long")) {
      // Slow enough for a command to run beside it.
      await new Promise((resolve) => setTimeout(resolve, 25));
      if (step > LONG) return { content: `${word} is done.` };
      args = { path: `${word}/f${step}.txt` };
    }
    const call = { id: `${word}-${step}`, name: "file_read", arguments: args };
    return { content: "", toolCalls: [call] };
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
  return { model, steps: (word: string) => steps.get(word) ?? 0 };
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
    const { model, steps } = scripted();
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
      },
      args: ["--model", "fixture", "--brain-dir", path.join(workspace, "brain")],
      workspaceRoot: workspace,
    });
    controller = made;
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await made.start(handlers);
    return {
      steps,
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
    "core ends %s, with an answer",
    async (line, says) => {
      const one = await chat();
      one.type(line);
      await one.says(says);
      expect(one.steps("circle-a")).toBeLessThan(25);
    },
    60_000,
  );

  it("core ends a command too whose steps differ a little and bring nothing new", async () => {
    const one = await chat();
    one.type("/delegate researcher lines-a");
    await one.says(LAST);
    expect(one.steps("lines-a")).toBeLessThan(60);
  }, 60_000);

  it("its own watch ends a message, after more steps than a command has", async () => {
    const one = await chat();
    one.type("circle-a");
    await one.says("The last 32 steps brought nothing new");
    await one.says(LAST);
    expect(one.steps("circle-a")).toBeGreaterThan(32);
    expect(one.steps("circle-a")).toBeLessThan(45);
  }, 60_000);

  it("each run of one chat ends by its own rule, also when a command runs beside a message", async () => {
    const one = await chat();
    one.type("long-1");
    await one.says("long-1 is done.");
    one.type("/delegate researcher circle-d");
    await one.says(LAST);
    expect(one.steps("circle-d")).toBeLessThan(25);

    one.type("long-2");
    await vi.waitFor(() => expect(one.steps("long-2")).toBeGreaterThan(3), { timeout: 10_000 });
    one.type("/btw what is circle-b?");
    await one.says("side answer");
    expect(one.steps("circle-b")).toBeLessThan(25);
    await one.says("long-2 is done.");

    one.type("long-3");
    await one.says("long-3 is done.");
    for (const word of ["long-1", "long-2", "long-3"]) expect(one.steps(word)).toBe(LONG + 1);
    expect(one.shown.join("\n")).not.toContain("brought nothing new");
  }, 90_000);
});
