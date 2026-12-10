import assert from "node:assert/strict";
import { test } from "node:test";
import { recordUtterance, simulatedClock, withSpeechApi } from "../../speech-fake.ts";
import { main } from "./latency.ts";

test("a slow transcription over its cap makes the turn DEGRADE and names the stage; the trace gets one event", async () => {
  const clock = simulatedClock();
  const { result } = await withSpeechApi(() => main(recordUtterance("book a table"), clock.now), {
    onCall: (call) => clock.advance(call.api === "transcriptions" ? 420 : 200)
  });
  assert.equal(result.decision?.kind, "DEGRADE");
  assert.equal(result.decision?.offendingStage, "stt");
  assert.equal(result.decision?.offendingStageMs, 420);
  assert.equal(result.decision?.recommendedModel, "openai:gpt-4o-mini");
  assert.deepEqual(result.decision?.samples, [
    { stage: "stt", elapsedMs: 420 }, { stage: "llm", elapsedMs: 0 }, { stage: "tts", elapsedMs: 200 }
  ]);
  assert.deepEqual(result.events, [{
    kind: "DEGRADE", totalMs: 620, protocol: "v1", offendingStage: "stt", offendingStageMs: 420, recommendedModel: "openai:gpt-4o-mini"
  }]);
});

test("a fast turn passes, with no recommended model", async () => {
  const clock = simulatedClock();
  const { result } = await withSpeechApi(() => main(recordUtterance("hi"), clock.now), { onCall: () => clock.advance(100) });
  assert.equal(result.decision?.kind, "PASS");
  assert.equal(result.decision?.recommendedModel, undefined);
});
