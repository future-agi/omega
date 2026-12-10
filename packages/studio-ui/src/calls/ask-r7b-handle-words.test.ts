import type { StudioNodeToolCall } from "@omega/studio-protocol/client";
import { expect, it } from "vitest";
import { askProgressWords } from "./ask-words.js";

const handle: StudioNodeToolCall = {
  callId: "ask-1", toolName: "ask_agent", source: "model", tag: null, status: "succeeded", startedAt: null,
  durationMs: 10, progress: [], error: null, arguments: { agent: "travel-desk", wait: "handle" },
  ask: { status: "open", code: null, agentId: "travel-desk", agentName: "Travel Desk", sent: 1, limit: 2, runId: null, open: true }
};

it("says an explicit handle ask can be collected without saying the caller stopped waiting", () => {
  expect(askProgressWords([handle], () => undefined, true))
    .toBe("asked Travel Desk (ask-1): answer can be collected later · 1 of 2 asks sent");
});

it("says the caller stopped waiting when its ask timed out", () => {
  const timedOut: StudioNodeToolCall = { ...handle, arguments: { agent: "travel-desk" },
    ask: { ...handle.ask!, status: "timed_out", code: "ask_timeout" } };
  expect(askProgressWords([timedOut], () => undefined, true))
    .toBe("asked Travel Desk (ask-1): stopped waiting, answer can be collected later · 1 of 2 asks sent");
});
