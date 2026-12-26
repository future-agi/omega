/**
 * F-L03-04 (MA-N6) proof: on a recorded session, `/cost` equals the vendor list price times the tokens,
 * within 1%.
 *
 * The session is a real Vertex AI Gemini 3.5 Flash recording (computer-use desktop run, 2026-10-08):
 * three calls whose `usageMetadata` carries prompt, cached, output and thinking counts as Google billed
 * them. Each turn replays one recorded response through core's real Vertex AI streaming provider, with
 * the recorded usage byte for byte; only the answer parts are replaced by text, so the chat runs no
 * desktop tool. The expected figure is computed here from the recorded counts and Google's list price as
 * its page prints it, not from the chat's code; the test then checks that core's cited list carries the
 * same price.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createVertexGeminiStreamingProvider,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  OMEGA_MODEL_LIST_PRICES
} from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { useOwnOmegaHome } from "./own-omega-home.test-helper.js";

useOwnOmegaHome();

interface RecordedUsage {
  readonly promptTokenCount: number;
  readonly candidatesTokenCount: number;
  readonly thoughtsTokenCount?: number;
  readonly cachedContentTokenCount?: number;
  readonly totalTokenCount: number;
}
interface RecordedCall {
  readonly response: { readonly usageMetadata: RecordedUsage; readonly modelVersion: string; readonly responseId: string };
}

/** Vertex AI, Gemini 3 Standard, Gemini 3.5 Flash, Global, per million tokens (read 2026-10-24). */
const LIST = { input: 1.5, cachedInput: 0.15, output: 9 } as const;

const RECORDING = new URL("../../../computer-use-provider/src/fixtures/gemini-vertex-desktop.recording.json", import.meta.url);
const RECORDED: readonly RecordedCall[] = JSON.parse(readFileSync(RECORDING, "utf8")) as RecordedCall[];

const WORKSPACE = mkdtempSync(path.join(tmpdir(), "omega-cost-recorded-"));
afterAll(() => rmSync(WORKSPACE, { recursive: true, force: true }));

function capture(): { stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return { stdout: { write: (v: string) => (buffer.push(v), true) }, text: () => buffer.join("") };
}
async function* scriptedLines(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) yield line;
}

/** Serves the recorded responses in order, as Vertex AI's SSE stream or JSON body; counts the calls. */
function replayFetch(calls: string[]): typeof fetch {
  return async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    const recorded = RECORDED[calls.length];
    calls.push(url);
    if (recorded === undefined) return new Response("no more recorded responses", { status: 500 });
    const body = {
      candidates: [{ content: { role: "model", parts: [{ text: `recorded turn ${calls.length}` }] }, finishReason: "STOP" }],
      usageMetadata: recorded.response.usageMetadata,
      modelVersion: recorded.response.modelVersion,
      responseId: recorded.response.responseId
    };
    return url.includes(":streamGenerateContent")
      ? new Response(`data: ${JSON.stringify(body)}\r\n\r\n`, { headers: { "content-type": "text/event-stream" } })
      : new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  };
}

describe("F-L03-04 — /cost on a recorded Vertex AI session", () => {
  it("equals Google's list price times the recorded tokens, within 1%", async () => {
    let expectedUsd = 0;
    for (const { response: { usageMetadata: u } } of RECORDED) {
      const cached = u.cachedContentTokenCount ?? 0;
      expectedUsd += ((u.promptTokenCount - cached) * LIST.input + cached * LIST.cachedInput
        + (u.candidatesTokenCount + (u.thoughtsTokenCount ?? 0)) * LIST.output) / 1_000_000;
    }
    // The recording has 3 calls, 6,404 of its 13,036 prompt tokens read from the cache, and 205 thinking tokens.
    expect(RECORDED).toHaveLength(3);
    expect(expectedUsd).toBeCloseTo(0.0138786, 7);

    const calls: string[] = [];
    const provider = createVertexGeminiStreamingProvider({
      tokenSource: async () => "fixture-token",
      project: "fixture-project",
      location: "global",
      model: "gemini-3.5-flash",
      fetch: replayFetch(calls)
    });
    expect(provider.id).toBe("vertex:gemini-3.5-flash");
    const out = capture();
    await chatCommand(["--model", "gemini-3.5-flash", "--session", "cost-recorded"], {
      stdout: out.stdout,
      isTty: false,
      provider,
      workspace: WORKSPACE,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      stdin: scriptedLines(["first", "second", "third", "/cost --json", "/exit"])
    });
    expect(calls, out.text()).toHaveLength(3);
    for (const url of calls) expect(new URL(url).hostname).toBe("aiplatform.googleapis.com");
    const costLine = out.text().split("\n").find((line) => line.includes("\"omega-chat-cost/v0\""));
    expect(costLine, out.text()).toBeDefined();
    const cost = (JSON.parse(costLine!) as { cost: { inputTokens: number; outputTokens: number; priced: boolean; usd: number } }).cost;
    expect(cost.priced).toBe(true);
    expect(cost.inputTokens).toBe(13_036);
    expect(Math.abs(cost.usd - expectedUsd) / expectedUsd).toBeLessThan(0.01);
    // At the old provisional $0.15 / $0.60 on input and output alone the same session showed $0.0020.
    expect(cost.usd).toBeGreaterThan(0.01);

    // The price the chat used is core's cited list price for this route, read from Google's page.
    const listed = OMEGA_MODEL_LIST_PRICES.find((entry) => entry.ids.includes("vertex:gemini-3.5-flash"))!;
    expect(listed.source.url).toBe("https://cloud.google.com/gemini-enterprise-agent-platform/generative-ai/pricing");
    expect(listed.price).toEqual({ inputPerMillionUsd: LIST.input, outputPerMillionUsd: LIST.output, cacheReadPerMillionUsd: LIST.cachedInput });
  }, 120_000);

  it("prices the same tokens on a regional route at the regional list price, by the provider the turns ran on", async () => {
    // Vertex AI, Non-global: $1.65 input, $0.165 cached input, $9.90 output per million tokens.
    let expectedUsd = 0;
    for (const { response: { usageMetadata: u } } of RECORDED) {
      const cached = u.cachedContentTokenCount ?? 0;
      expectedUsd += ((u.promptTokenCount - cached) * 1.65 + cached * 0.165
        + (u.candidatesTokenCount + (u.thoughtsTokenCount ?? 0)) * 9.9) / 1_000_000;
    }
    const calls: string[] = [];
    const provider = createVertexGeminiStreamingProvider({
      tokenSource: async () => "fixture-token",
      project: "fixture-project",
      location: "us-central1",
      model: "gemini-3.5-flash",
      fetch: replayFetch(calls)
    });
    expect(provider.id).toBe("vertex:gemini-3.5-flash@us-central1");
    const out = capture();
    // --model names the bare model, whose own price is the global one: the provider's id decides.
    await chatCommand(["--model", "gemini-3.5-flash", "--session", "cost-recorded-regional"], {
      stdout: out.stdout,
      isTty: false,
      provider,
      workspace: WORKSPACE,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      stdin: scriptedLines(["first", "second", "third", "/cost --json", "/exit"])
    });
    expect(calls, out.text()).toHaveLength(3);
    for (const url of calls) expect(new URL(url).hostname).toBe("us-central1-aiplatform.googleapis.com");
    const costLine = out.text().split("\n").find((line) => line.includes("\"omega-chat-cost/v0\""));
    const cost = (JSON.parse(costLine!) as { cost: { priced: boolean; usd: number } }).cost;
    expect(cost.priced).toBe(true);
    expect(Math.abs(cost.usd - expectedUsd) / expectedUsd).toBeLessThan(0.01);
  }, 120_000);
});
