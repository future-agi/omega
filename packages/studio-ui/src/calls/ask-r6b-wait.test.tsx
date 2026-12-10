import { expect, it } from "vitest";
import type { StudioAskOutcome, StudioNodeToolCall } from "@omega/studio-protocol/client";
import { usedWords } from "../inspector/step-words.js";
import { toolRowWords } from "./StepNestedCalls.js";

const startedAt = "2026-11-20T00:00:00.000Z";
const ask: StudioAskOutcome = {
  status: "timed_out", code: "ask_timeout", agentId: "desk", agentName: "Travel Desk", runId: null, sent: 1, limit: 2, open: false,
  collectedBy: { callId: "collect", afterMs: 9_300, status: "failed" }
};

function words(extra: Partial<StudioNodeToolCall>) {
  const call: StudioNodeToolCall = { callId: "send", toolName: "ask_agent", source: "model", tag: null, status: "succeeded",
    startedAt, durationMs: 8_700, progress: [], error: null, arguments: null, ask, ...extra };
  return [toolRowWords(call), ...usedWords([{ kind: "tool", seq: 1, at: startedAt, call }], undefined).tools];
}

it("inspects the configured ask wait independently of the tool wall duration and collection elapsed time", () => {
  for (const output of words({ askWait: { timeoutMs: 3_000, limit: 2 }, result: { timeoutMs: 5_000 } })) {
    expect(output).toContain("Collect failed 9.3 s after the ask (collect) · stopped waiting at 3.0 s");
    expect(output).not.toContain("stopped waiting at 8.7 s");
  }
});

it("uses the timeout recorded on a kept outcome when the start does not have a wait", () => {
  for (const output of words({ result: { status: "timed_out", timeoutMs: 2_500 } })) {
    expect(output).toContain("Collect failed 9.3 s after the ask (collect) · stopped waiting at 2.5 s");
  }
});

it("omits the numeric ask wait when it was not recorded", () => {
  for (const output of words({ askWait: { timeoutMs: null, limit: 2 } })) {
    expect(output).toContain("Collect failed 9.3 s after the ask (collect)");
    expect(output).not.toContain("stopped waiting at");
  }
});
