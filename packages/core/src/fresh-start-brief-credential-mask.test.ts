import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createBriefSynthesizerFromProvider } from "./brief-synthesizer-port.js";
import type { BuildFreshStartBriefInput } from "./fresh-start.js";
import {
  registerKnownSecretValuesSource,
  resetKnownSecretValuesSourcesForTests,
  secretValueSpellingsOf
} from "./provider-secret-mask.js";
import { RuntimeContextManager, type ContextReviewInput } from "./runtime-context-manager.js";
import type { ModelProvider, ModelRequest } from "./types.js";

// Records the turns RuntimeContextManager hands the fresh-start compaction organ.
const briefInputs = vi.hoisted((): BuildFreshStartBriefInput[] => []);
vi.mock("./fresh-start.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./fresh-start.js")>();
  return {
    ...actual,
    buildFreshStartBrief: (input: BuildFreshStartBriefInput, ...rest: unknown[]) => {
      briefInputs.push(input);
      return (actual.buildFreshStartBrief as (...args: unknown[]) => unknown)(input, ...rest);
    }
  };
});

// Synthetic credential, assembled at runtime so no scanner mistakes it for a real key.
const KEY = ["sk", "synthetic", "fsbrief", "0123456789abcdef"].join("-");

function expectNoKey(text: string): void {
  for (const spelling of secretValueSpellingsOf(KEY)) expect(text).not.toContain(spelling);
}

function stuckReview(): ContextReviewInput {
  return {
    turn: 1,
    anchor: { systemPrompt: "SYS", goal: "read the settings", constraints: [] },
    messages: [
      { role: "user", content: "read the config file" },
      { role: "assistant", content: "", toolCalls: [{ id: "call-1", name: "read_file", arguments: { path: ".env" } }] },
      { role: "tool", toolCallId: "call-1", name: "read_file", content: `OPENAI_API_KEY=${KEY}\nDEBUG=1` },
      { role: "system", content: `platform note ${KEY}` },
      { role: "user", content: "my own words" }
    ],
    estTokens: 100,
    recallCoverage: 0,
    rotSignals: [],
    repeatedToolKey: "read_file",
    repeatCount: 4,
    turnsSinceCoreProgress: 0,
    sandboxId: "sbx-1"
  };
}

const THRESHOLDS = { compactAtTokenFraction: 0.7, consolidateAtEpisodicPressure: 10, stuckRepeatCount: 3, stallTurns: 5, maxFreshStarts: 3 };

beforeEach(() => {
  briefInputs.length = 0;
  resetKnownSecretValuesSourcesForTests();
  registerKnownSecretValuesSource(() => [KEY]);
});
afterEach(() => {
  resetKnownSecretValuesSourcesForTests();
});

describe("fresh-start brief turns mask known credentials before flattening", () => {
  it("the turns, the brief synthesizer request and the reseed carry no raw credential", async () => {
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: "brief",
      supports: ["text"],
      async generate(request) {
        requests.push(request);
        return { content: JSON.stringify({ keyFacts: ["fact"], lessonsLearned: ["lesson"], frameShift: "try another tool" }) };
      }
    };
    const manager = new RuntimeContextManager({
      thresholds: THRESHOLDS,
      windowMax: 200_000,
      briefSynthesizer: createBriefSynthesizerFromProvider(provider, { id: "judge", name: "judge", instructions: "", model: "m" })
    });
    const result = await manager.reviewTurn(stuckReview());
    expect(result.decision.action).toBe("freshStart");
    expect(briefInputs).toHaveLength(1);
    const summaries = briefInputs[0]!.turns.map((turn) => turn.contentSummary);
    expectNoKey(JSON.stringify(summaries));
    expect(summaries).toContain("OPENAI_API_KEY=[redacted]\nDEBUG=1");
    expect(summaries).toContain("platform note [redacted]");
    expect(summaries).toContain("my own words");
    expect(requests).toHaveLength(1);
    expectNoKey(JSON.stringify(requests[0]!.messages));
    expectNoKey(JSON.stringify(result.freshStartMessages));
  });

  it("the structural brief without a synthesizer carries no raw credential", async () => {
    const manager = new RuntimeContextManager({ thresholds: THRESHOLDS, windowMax: 200_000 });
    const result = await manager.reviewTurn(stuckReview());
    expect(result.decision.action).toBe("freshStart");
    expect(briefInputs).toHaveLength(1);
    expectNoKey(JSON.stringify(briefInputs[0]!.turns));
    expectNoKey(JSON.stringify(result.freshStartMessages));
  });
});
