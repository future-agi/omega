import assert from "node:assert/strict";
import { test } from "node:test";
import { OmegaRealtimeSession } from "@omega/core";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./session-signals.ts";

test("the final transcript is appended, and 500 ms of silence after 450 ms of speech commits the turn", async () => {
  const exchanges = [replyExchange("openai:gpt-4o-mini", { id: "01", text: "Yes, until 6 pm." }, { userIncludes: ["Is the Soma branch open?"] })];
  const { result } = await withReplay({ exchanges }, main);
  assert.equal(result.done.result?.output.content, "Yes, until 6 pm.");
  assert.deepEqual(result.done.evaluation.actions.map((a) => a.reason), ["speech_then_silence"]);
  const detected = result.events.find((e) => e.kind === "realtime.turn.detected");
  assert.ok(detected, "the detection is recorded before the turn");
  const started = result.events[0]!.data.turnHandling as Record<string, unknown>;
  assert.deepEqual(started.endpointing, { mode: "dynamic", minDelayMs: 300, maxDelayMs: 1200 }, "recorded only");
});

test("realtime_llm detection with interruption turned off refuses to start", async () => {
  const session = new OmegaRealtimeSession({
    agent: { id: "a", name: "A", instructions: "x", model: "m" },
    turnHandling: { turnDetection: { mode: "realtime_llm" }, interruption: { enabled: false } }
  });
  await assert.rejects(session.start(), /Realtime LLM turn detection requires interruption\.enabled to remain true\./);
});
