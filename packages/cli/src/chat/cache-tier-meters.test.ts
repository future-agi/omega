import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelUsage, TraceEvent } from "@omega/core";
import { afterAll, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { createEventStream } from "../event-stream.js";
import { personPacedRequests } from "../providers/resolve-selection.js";
import { createAtifTrajectoryRecorder } from "./atif-trajectory.js";
import { priceChatTurn } from "./turn-cost.js";

const folder = mkdtempSync(path.join(tmpdir(), "omega-cache-tier-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const MODEL = "claude-opus-5-6";
const price = (usage: ModelUsage): number | undefined =>
  priceChatTurn({ providerId: MODEL, model: MODEL, usage })?.usd;
const trace = (kind: string, data: Readonly<Record<string, unknown>>): TraceEvent =>
  ({
    id: kind,
    traceId: "t",
    runId: "r",
    kind,
    timestamp: "2026-01-01T00:00:00.000Z",
    data,
  }) as unknown as TraceEvent;

function trajectoryOf(usage: ModelUsage, end: TraceEvent = trace("run.finished", {})) {
  const outputPath = path.join(folder, `${Math.random()}.json`);
  const recorder = createAtifTrajectoryRecorder({
    outputPath,
    sessionId: "s",
    agentVersion: "0",
    modelName: MODEL,
    priceUsage: (counted) => ({ usd: price(counted)! }),
  });
  recorder.beginTurn("Hello");
  for (const event of [
    trace("run.started", {}),
    trace("model.responded", { model: MODEL, response: { content: "Hi" }, usage }),
    end,
  ])
    recorder.observeTrace(event);
  recorder.endTurn();
  return JSON.parse(readFileSync(outputPath, "utf8"));
}

const written = { inputTokens: 1_000_000, outputTokens: 0, cacheWriteInputTokens: 1_000_000 };

describe("the trajectory and the event stream price one call alike", () => {
  it.each([
    ["one-hour writes", { ...written, cacheWrite1hInputTokens: 1_000_000 }],
    ["five-minute writes", { ...written, cacheWrite1hInputTokens: 0 }],
    ["both", { ...written, cacheWrite1hInputTokens: 250_000 }],
  ])("%s", (_name, usage) => {
    const trajectory = trajectoryOf(usage);
    expect(trajectory.final_metrics.total_cost_usd).toBeCloseTo(price(usage)!, 9);
    expect(trajectory.steps.at(-1).metrics.extra).toMatchObject({
      cache_write_tokens: 1_000_000,
      cache_write_5m_tokens: 1_000_000 - usage.cacheWrite1hInputTokens,
      cache_write_1h_tokens: usage.cacheWrite1hInputTokens,
    });
  });

  it("prices the lifetimes differently, so a mixed-up one shows", () => {
    expect(price({ ...written, cacheWrite1hInputTokens: 1_000_000 })).toBeGreaterThan(
      price({ ...written, cacheWrite1hInputTokens: 0 })!,
    );
  });

  it("leaves the split out when the reply gave none", () => {
    const { extra } = trajectoryOf(written).steps.at(-1).metrics;
    expect(extra).toHaveProperty("cache_write_tokens");
    expect(extra).not.toHaveProperty("cache_write_5m_tokens");
    expect(extra).not.toHaveProperty("cache_write_1h_tokens");
  });
});

describe("omega chat, from the wire to both records", () => {
  /** One answer whose cache writes the server splits as `split`, and what both records say it cost. */
  async function costsOf(split: Readonly<Record<string, number>> | undefined) {
    const server = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        const event = (type: string, data: Readonly<Record<string, unknown>>): void => {
          response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        };
        const usage = {
          input_tokens: 10,
          cache_creation_input_tokens: 100_000,
          ...(split === undefined ? {} : { cache_creation: split }),
        };
        response.writeHead(200, { "content-type": "text/event-stream" });
        event("message_start", { message: { id: "m", role: "assistant", content: [], usage } });
        event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
        event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Hi." } });
        event("content_block_stop", { index: 0 });
        event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } });
        event("message_stop", {});
        response.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { readonly port: number };
    const home = mkdtempSync(path.join(folder, "home-"));
    const workspace = path.join(home, "workspace");
    mkdirSync(workspace);
    const atifPath = path.join(home, "trajectory.json");
    let printed = "";
    try {
      const flags = ["--backend", "anthropic", "--model", MODEL, "--json", "--events", "--lean"];
      const code = await chatCommand([...flags, "--atif-path", atifPath, "Hello"], {
        workspace,
        isTty: false,
        stdout: {
          write: (chunk: string) => {
            printed += chunk;
            return true;
          },
        },
        env: {
          PATH: process.env.PATH,
          HOME: home,
          OMEGA_HOME: path.join(home, ".omega"),
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
          ANTHROPIC_API_KEY: "test-key",
        },
      });
      expect(code).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    const records = printed
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Readonly<Record<string, unknown>>);
    const trajectory = JSON.parse(readFileSync(atifPath, "utf8"));
    return {
      events: records.find(({ type }) => type === "turn.completed")?.cost_usd as number,
      trajectory: trajectory.final_metrics.total_cost_usd as number,
      extra: trajectory.steps.at(-1).metrics.extra,
    };
  }

  it("agrees on the cost of one-hour writes", async () => {
    const hour = { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 100_000 };
    const { events, trajectory, extra } = await costsOf(hour);
    const usage = { inputTokens: 100_010, outputTokens: 5, cacheWriteInputTokens: 100_000 };
    expect(events).toBeCloseTo(price({ ...usage, cacheWrite1hInputTokens: 100_000 })!, 9);
    expect(trajectory).toBeCloseTo(events, 9);
    expect(extra).toMatchObject({ cache_write_1h_tokens: 100_000, cache_write_5m_tokens: 0 });
  }, 120_000);

  it("agrees on five-minute writes, and says nothing of a split nobody reported", async () => {
    const minutes = { ephemeral_5m_input_tokens: 100_000, ephemeral_1h_input_tokens: 0 };
    const known = await costsOf(minutes);
    expect(known.trajectory).toBeCloseTo(known.events, 9);
    expect(known.extra).toMatchObject({ cache_write_5m_tokens: 100_000 });
    const unknown = await costsOf(undefined);
    expect(unknown.trajectory).toBeCloseTo(unknown.events, 9);
    expect(unknown.extra).not.toHaveProperty("cache_write_5m_tokens");
  }, 120_000);
});

describe("how a run ended", () => {
  const finished = (end: TraceEvent, status: "completed" | "failed") => {
    const lines: string[] = [];
    const stream = createEventStream((line) => {
      lines.push(line);
    });
    stream.trace(trace("run.started", {}));
    stream.trace(end);
    stream.finish(status, "");
    return JSON.parse(lines.at(-1)!);
  };

  it.each([
    ["run.finished", "completed", "refusal"],
    ["run.finished", "completed", "empty_reply"],
    ["run.finished", "completed", "output_truncated"],
    ["run.failed", "failed", "empty_reply"],
    ["run.failed", "failed", "aborted"],
  ] as const)("%s, %s: %s stands beside the status", (kind, status, terminalOutcome) => {
    const end = trace(kind, { terminalOutcome });
    expect(finished(end, status)).toMatchObject({ status, outcome: terminalOutcome });
    expect(trajectoryOf(written, end).extra.terminal_outcome).toBe(terminalOutcome);
  });

  it("an ordinary answer has no extra word in the event stream", () => {
    const end = trace("run.finished", { terminalOutcome: "completed_with_output" });
    expect(finished(end, "completed")).not.toHaveProperty("outcome");
  });
});

describe("personPacedRequests", () => {
  it("expects pauses only with a person at both ends", () => {
    expect(personPacedRequests({ isTTY: true }, { isTTY: true }).expectedIdleMs).toBeGreaterThan(
      5 * 60_000,
    );
    expect(personPacedRequests({ isTTY: true }, {})).toEqual({});
    expect(personPacedRequests({}, { isTTY: true })).toEqual({});
  });
});
