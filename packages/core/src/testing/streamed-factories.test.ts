import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { collectModelStream } from "../streaming.js";
import { answerStream, REQUEST, sse, USAGE } from "../t0-replay.fixture.js";
import { markTestFetch } from "../test-fetch-mark.js";
import type { ModelProvider } from "../types.js";
import { LIVE_MATRIX_OUTPUT_CAPS, liveModelMatrix } from "./live-matrix.js";
import { liveOrScripted } from "./live-model.js";

// Only the HTTP boundary is fake. In particular, neither factory gets a retry override.
function interruptedVendor(deltas: readonly Record<string, unknown>[] = [{ reasoning_content: "checking" }]) {
  const sends: { url: string; body: Record<string, unknown> }[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    sends.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    // A real EOF after reasoning: no visible text, finish_reason, [DONE], or HTTP refusal.
    if (sends.length === 1) return sse(deltas.map(delta => ({ choices: [{ index: 0, delta }] })), false);
    if (sends.length === 2) return answerStream("replacement answer");
    throw new Error("unexpected physical send after replacement");
  };
  return { fetch, sends };
}

beforeEach(() => { vi.stubEnv("OMEGA_LIVE_SPEND_LOG", undefined); });
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function expectBudgetedReplacement(model: ModelProvider, vendor: ReturnType<typeof interruptedVendor>) {
  const request = { ...REQUEST, maxOutputTokens: 8192 };
  expect(vendor.sends).toHaveLength(0);
  expect(model).toMatchObject({ calls: 0, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } });
  await expect(collectModelStream(model.stream!(request))).resolves.toMatchObject({ content: "replacement answer", usage: USAGE });
  expect(vendor.sends).toHaveLength(2);
  expect(model).toMatchObject({ calls: 2, usage: USAGE });
  await expect(collectModelStream(model.stream!(request))).rejects.toThrow(/refusing call 3/);
  expect(vendor.sends).toHaveLength(2);
  expect(model).toMatchObject({ calls: 2, usage: USAGE });
}

it("liveOrScripted streams the local replacement and charges both sends to its call cap", async () => {
  const vendor = interruptedVendor();
  vi.stubGlobal("fetch", markTestFetch(vendor.fetch));
  const baseUrl = "http://localhost:11434/v1";
  const model = liveOrScripted({
    env: { OMEGA_LIVE_MODEL: "openai-compatible:local-test", OMEGA_LIVE_BASE_URL: baseUrl },
    scripted: { turns: ["scripted fallback"] }, stream: true, maxCalls: 2
  });
  await expectBudgetedReplacement(model, vendor);
  for (const send of vendor.sends) {
    expect(send).toMatchObject({ url: `${baseUrl}/chat/completions`, body: { model: "local-test", stream: true } });
  }
});

const thought = { reasoning_content: "checking" };
const tool = { id: "t", type: "function", index: 0, function: { name: "effect", arguments: "" } };
for (const [label, deltas, retry] of [
  ["retry disabled", [thought], "off"],
  ["no reasoning text", [{ reasoning_content: "" }], undefined],
  ["visible text", [{ ...thought, content: "answer started" }], undefined],
  ["audio output", [{ ...thought, audio: { data: "YQ==" } }], undefined],
  ["tool start", [{ ...thought, tool_calls: [tool] }], undefined],
  ["earlier legacy function call", [{ function_call: tool.function }, thought], undefined]
] as const) {
  it(`does not replay an interrupted local stream with ${label}`, async () => {
    const vendor = interruptedVendor(deltas);
    vi.stubGlobal("fetch", markTestFetch(vendor.fetch));
    const model = liveOrScripted({ scripted: { turns: [] }, stream: true, maxCalls: 2,
      env: { OMEGA_LIVE_MODEL: "openai-compatible:local-test", OMEGA_LIVE_BASE_URL: "http://localhost:11434/v1", OMEGA_MODEL_RETRY: retry } });
    await expect(collectModelStream(model.stream!(REQUEST))).rejects.toMatchObject({ code: "MODEL_STREAM_INTERRUPTED" });
    expect(vendor.sends).toHaveLength(1);
    expect(model).toMatchObject({ calls: 1 });
  });
}

it("the built-in Groq matrix entry streams the replacement within both call and output caps", async () => {
  const vendor = interruptedVendor();
  // Fail closed even if the factory stops passing its injected fetch down to the route.
  vi.stubGlobal("fetch", async () => { throw new Error("Groq must use the matrix fetch"); });
  const groq = liveModelMatrix({ env: { GROQ_API_KEY: "placeholder" }, vendors: ["groq"], fetch: vendor.fetch, maxCalls: 2 })
    .find((entry) => entry.vendor === "groq")!;
  const model = groq.createModel({ stream: true });
  await expectBudgetedReplacement(model, vendor);
  for (const send of vendor.sends) {
    expect(send).toMatchObject({ url: "https://api.groq.com/openai/v1/chat/completions", body: { stream: true, max_tokens: LIVE_MATRIX_OUTPUT_CAPS["groq"] } });
  }
});
