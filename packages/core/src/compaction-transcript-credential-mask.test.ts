import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  registerKnownSecretValuesSource,
  resetKnownSecretValuesSourcesForTests,
  secretValueSpellingsOf
} from "./provider-secret-mask.js";
import { RuntimeContextManager, renderCompactionTranscript, type ContextReviewInput } from "./runtime-context-manager.js";
import { summarizeHistoryMiddleware } from "./prebuilt-middleware.js";
import { SummaryBufferThreadStore } from "./summary-buffer-thread-store.js";
import { InMemoryThreadStore } from "./thread-memory.js";
import type { RuntimeMiddlewareContext } from "./runtime-middleware.js";
import type { Message, ModelProvider, ModelRequest } from "./types.js";

// Synthetic credential, assembled at runtime so no scanner mistakes it for a real key.
const KEY = ["sk", "synthetic", "c2mask", "0123456789abcdef"].join("-");

function expectNoKey(text: string): void {
  for (const spelling of secretValueSpellingsOf(KEY)) expect(text).not.toContain(spelling);
}

/** A transcript whose tool result, system note and tool error each quote the known credential. */
function leakyHistory(): Message[] {
  return [
    { role: "system", content: `platform note ${KEY}` },
    { role: "user", content: "read the config file" },
    { role: "assistant", content: "", toolCalls: [{ id: "call-1", name: "read_file", arguments: { path: ".env" } }] },
    { role: "tool", toolCallId: "call-1", name: "read_file", content: `OPENAI_API_KEY=${KEY}\nDEBUG=1` },
    { role: "assistant", content: "found the settings" },
    { role: "tool", toolCallId: "call-2", name: "read_file", content: [{ type: "text", text: `error: bad key ${KEY}` }] },
    ...Array.from({ length: 12 }, (_, i): Message => i % 2 === 0
      ? { role: "user", content: `turn ${i} request` }
      : { role: "assistant", content: `turn ${i} reply` })
  ];
}

beforeEach(() => {
  resetKnownSecretValuesSourcesForTests();
  registerKnownSecretValuesSource(() => [KEY]);
});
afterEach(() => {
  resetKnownSecretValuesSourcesForTests();
});

describe("summarizer transcripts mask known credentials before flattening", () => {
  it("renderCompactionTranscript masks tool, system and developer text and keeps user text", () => {
    const transcript = renderCompactionTranscript(
      [...leakyHistory(), { role: "developer", content: `dev ${KEY}` }, { role: "user", content: "my own words" }],
      { role: "system", content: `prior summary ${KEY}` }
    );
    expectNoKey(transcript);
    expect(transcript).toContain("[tool] OPENAI_API_KEY=[redacted]");
    expect(transcript).toContain("[system] prior summary [redacted]");
    expect(transcript).toContain("[user] my own words");
  });

  it("RuntimeContextManager organized compaction hands the summarizer a masked transcript", async () => {
    const seen: string[] = [];
    const manager = new RuntimeContextManager({
      thresholds: { compactAtTokenFraction: 0.7, consolidateAtEpisodicPressure: 10, stuckRepeatCount: 3, stallTurns: 5, maxFreshStarts: 3 },
      windowMax: 200_000,
      compactionKeepRecent: 4,
      transcriptSummarizer: async ({ transcript }) => { seen.push(transcript); return "short summary"; }
    });
    const review: ContextReviewInput = {
      turn: 1,
      anchor: { systemPrompt: "SYS", goal: "goal", constraints: [] },
      messages: [{ role: "system", content: "SYS" }, ...leakyHistory().slice(1)],
      estTokens: 150_000,
      recallCoverage: 0,
      rotSignals: [],
      repeatCount: 0,
      turnsSinceCoreProgress: 0,
      sandboxId: "sbx-1"
    };
    await manager.reviewTurn(review);
    expect(seen).toHaveLength(1);
    expectNoKey(seen[0]!);
    expect(seen[0]).toContain("[redacted]");
  });

  it("summarizeHistoryMiddleware built-in model request carries no raw credential", async () => {
    const requests: ModelRequest[] = [];
    const model: ModelProvider = { id: "sum", supports: ["text"], async generate(request) { requests.push(request); return { content: "short summary" }; } };
    const middleware = summarizeHistoryMiddleware({ maxTokens: 10, keepLastMessages: 2, model });
    const messages = leakyHistory();
    const context = { runId: "run-1", state: new Map() } as unknown as RuntimeMiddlewareContext;
    await middleware.beforeModel!({ agent: { id: "a", name: "a", instructions: "", model: "m" }, messages, tools: [], modalities: ["text"] }, context);
    expect(requests).toHaveLength(1);
    expectNoKey(JSON.stringify(requests[0]!.messages));
    expect(JSON.stringify(requests[0]!.messages)).toContain("[redacted]");
  });

  it("SummaryBufferThreadStore built-in provider request carries no raw credential", async () => {
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = { id: "sum", supports: ["text"], async generate(request) { requests.push(request); return { content: "short" }; } };
    const store = new SummaryBufferThreadStore({ store: new InMemoryThreadStore(), provider, maxTokenLimit: 0 });
    await store.append("s", leakyHistory().slice(1));
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) expectNoKey(JSON.stringify(request.messages));
    expect(requests.map((request) => JSON.stringify(request.messages)).join("")).toContain("[redacted]");
  });
});
