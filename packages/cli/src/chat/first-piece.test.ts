/** `ttft_ms` of the usage event about a message, on each surface: with a stand-in model, and nothing is sent anywhere. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  type ModelProvider,
  type ModelStreamEvent,
  type TraceEvent,
} from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { createFirstPieces } from "./first-piece.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import {
  collector,
  registerSettleCleanup,
  runSettleCleanups,
  settleTurn,
} from "./tui/settle-fixture.test-helper.js";

/** What the chat hands to the usage data. */
const captured = vi.hoisted(() => [] as { event: string; properties: Record<string, unknown> }[]);
vi.mock("../telemetry/index.js", async (original) => {
  const real = await original<typeof import("../telemetry/index.js")>();
  const getTelemetryClient: typeof real.getTelemetryClient = (options) =>
    new Proxy(real.getTelemetryClient(options), {
      get(client, name) {
        if (name === "capture")
          return (event: string, properties: Record<string, unknown>) =>
            void captured.push({ event, properties });
        const value: unknown = Reflect.get(client, name, client);
        return typeof value === "function" ? value.bind(client) : value;
      },
    });
  return { ...real, getTelemetryClient };
});

const FIRST_MS = 150;
/** Everything behind the first piece takes far longer, so that no other moment can be meant. */
const REST_MS = 1_500;
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const text = (content: string): ModelStreamEvent => ({ kind: "model.stream.delta", content });
const done = (content: string): ModelStreamEvent => ({
  kind: "model.stream.completed",
  response: { content },
});

/** Each request is answered by the next of these; the last one stays. */
function model(...answers: (() => AsyncIterable<ModelStreamEvent>)[]): ModelProvider {
  return {
    id: "gpt-4o",
    supports: ["text", "tools"],
    generate: async () => ({ content: "the whole answer" }),
    stream: () => (answers.length > 1 ? answers.shift()! : answers[0]!)(),
  } as ModelProvider;
}
async function* slowAnswer() {
  await pause(FIRST_MS);
  yield text("first ");
  await pause(REST_MS);
  yield text("and last");
  yield done("first and last");
}
async function* toolFirst() {
  await pause(FIRST_MS);
  const toolCall = { id: "t1", name: "file_list", arguments: {} };
  yield {
    kind: "model.stream.tool_call_delta",
    toolCallDelta: { index: 0, id: "t1", name: "file_list", argumentsDelta: "{}" },
  } as ModelStreamEvent;
  yield { kind: "model.stream.tool_call", toolCall } as ModelStreamEvent;
  yield {
    kind: "model.stream.completed",
    response: { content: "", toolCalls: [toolCall] },
  } as ModelStreamEvent;
}
async function* textAfterLong() {
  await pause(REST_MS);
  yield text("the list");
  yield done("the list");
}
// biome-ignore lint/correctness/useYield: a request that fails before its first piece
async function* fails(): AsyncGenerator<ModelStreamEvent> {
  await pause(FIRST_MS);
  throw new Error("the service is down");
}

let home: string;
beforeEach(async () => {
  captured.length = 0;
  home = await mkdtemp(path.join(tmpdir(), "omega-first-piece-"));
  vi.stubEnv("OMEGA_HOME", path.join(home, ".omega"));
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(home, "brain"));
});
afterEach(async () => {
  await runSettleCleanups();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});
const turns = (): Record<string, unknown>[] =>
  captured
    .filter(({ event }) => event === "tui_turn_completed")
    .map(({ properties }) => properties);
const expectFirstPiece = (turn: Record<string, unknown> | undefined): void => {
  expect(turn?.["ttft_ms"]).toBeGreaterThanOrEqual(FIRST_MS - 10);
  expect(turn?.["ttft_ms"]).toBeLessThan(REST_MS);
  expect(Number.isInteger(turn?.["ttft_ms"])).toBe(true);
  expect(["100ms-500ms", "500ms-2s"]).toContain(turn?.["ttft_bucket"]);
};

const inLine = async (provider: ModelProvider, ...args: string[]): Promise<void> => {
  async function* lines() {
    yield "what is in this folder?";
  }
  await chatCommand(["--no-tui", "--lean", "--model", "gpt-4o", "--max-retries", "0", ...args], {
    env: { ...process.env, HOME: home },
    workspace: home,
    stdin: lines(),
    provider,
    stdout: { write: () => true },
    stderr: { write: () => true },
  } as unknown as Parameters<typeof chatCommand>[1]);
};
const onScreen = async (provider: ModelProvider): Promise<void> => {
  const controller = createLiveTuiController({
    io: {
      provider,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      workspace: home,
    },
    args: ["--model", "gpt-4o", "--no-society-auto", "--no-auto-compact", "--max-retries", "0"],
    workspaceRoot: home,
  });
  registerSettleCleanup(async () => void (await (controller.shutdown?.() ?? controller.stop())));
  const seen = collector();
  await controller.start(seen.handlers);
  controller.setWorkflowMode?.("direct");
  await settleTurn(controller, seen, "what is in this folder?");
  await vi.waitFor(() => expect(turns()).toHaveLength(1), { timeout: 10_000 });
};

const SURFACES: readonly [string, (provider: ModelProvider) => Promise<void>][] = [
  ["the full screen", onScreen],
  ["the line chat", (provider) => inLine(provider)],
  ["a single prompt", (provider) => inLine(provider, "-p", "what is in this folder?")],
  ["--json", (provider) => inLine(provider, "-p", "what is in this folder?", "--json")],
  [
    "--events",
    (provider) => inLine(provider, "-p", "what is in this folder?", "--json", "--events"),
  ],
];

describe.each(SURFACES)("%s", (_name, ask) => {
  it("tells how long the first piece of the answer took, and not the whole answer", async () => {
    await ask(model(slowAnswer));
    expect(turns()).toHaveLength(1);
    expectFirstPiece(turns()[0]);
    expect(turns()[0]!["duration_ms"]).toBeGreaterThan(REST_MS);
    expect(JSON.stringify(captured)).not.toMatch(/first and last|what is in this folder/u);
  }, 60_000);

  it("counts the first request of a message with tool steps", async () => {
    await ask(model(toolFirst, textAfterLong));
    expectFirstPiece(turns()[0]);
  }, 60_000);

  it("sends no number for a message without an answer", async () => {
    await ask(model(fails)).catch(() => undefined);
    for (const turn of turns())
      expect(Object.keys(turn).filter((name) => name.startsWith("ttft"))).toEqual([]);
  }, 60_000);
});

describe("the first piece of a run", () => {
  const event = (kind: string, traceId: string, data: object): TraceEvent =>
    ({ id: "e", traceId, runId: "r", kind, timestamp: "", data }) as unknown as TraceEvent;

  it("is the one of its first request, also when the sink has dropped it since", async () => {
    const pieces = createFirstPieces();
    const sink = new InMemoryTraceSink({ maxEvents: 2 });
    pieces.listen(sink);
    await sink.record(event("model.responded", "a", { timeToFirstChunkMs: 412.6 }));
    await sink.record(event("model.responded", "helper", { timeToFirstChunkMs: 9 }));
    for (let at = 0; at < 9; at += 1)
      await sink.record(event("model.responded", "a", { timeToFirstChunkMs: 7_000 }));
    expect(pieces.take("a")).toEqual({ ttft_ms: 413, ttft_bucket: "100ms-500ms" });
    expect(pieces.take("a")).toEqual({}); // told once
  });

  it("is not told when nobody measured it, and no later request takes its place", async () => {
    const pieces = createFirstPieces();
    const sink = new InMemoryTraceSink();
    pieces.listen(sink);
    await sink.record(event("model.responded", "a", {}));
    await sink.record(event("model.responded", "a", { timeToFirstChunkMs: 80 }));
    expect(pieces.take("a")).toEqual({});
    for (const wrong of [Number.NaN, -1, "80"]) {
      await sink.record(event("model.responded", "b", { timeToFirstChunkMs: wrong }));
      expect(pieces.take("b")).toEqual({});
    }
    expect(pieces.take(undefined)).toEqual({});
  });
});
