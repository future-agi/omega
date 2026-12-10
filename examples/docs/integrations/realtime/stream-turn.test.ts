import assert from "node:assert/strict";
import { test } from "node:test";
import { streamOmegaVoiceTurn, type OmegaVoiceTurnStreamEvent } from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { recordUtterance, withSpeechApi } from "./speech-fake.ts";
import { main } from "./stream-turn.ts";

async function* utterance(...parts: string[]) {
  for (const part of parts) yield recordUtterance(part);
}

test("each chunk is transcribed as it arrives, and the answer streams before synthesis", async () => {
  const answer = "The Mission branch closes at 6 pm.";
  const { result } = await withReplay({ exchanges: [replyExchange(MODELS.openai, { id: "01", text: answer }, { stream: true, userIncludes: ["when does the mission branch close"] })] }, () =>
    withSpeechApi(() => main(utterance("when does", "the mission branch close")))
  );
  assert.equal(result.result.heard, "when does the mission branch close");
  assert.equal(result.result.said, answer);
  assert.deepEqual(result.calls.map((c) => c.api), ["transcriptions", "transcriptions", "speech"]);
  const kinds = result.result.kinds;
  assert.deepEqual(kinds.slice(0, 5), ["voice.turn.started", "voice.transcription.started", "voice.transcription.delta", "voice.transcription.delta", "voice.transcription.completed"]);
  assert.ok(kinds.indexOf("voice.response.delta") < kinds.indexOf("voice.response.completed"));
  assert.ok(kinds.includes("voice.synthesis.audio_delta"), "the OpenAI provider streams synthesis");
  assert.deepEqual(kinds.slice(-2), ["voice.synthesis.completed", "voice.turn.completed"]);
});

test("a streamed turn governs latency with latencySlo, clock and traceSink, under the caller's trace ids", async () => {
  const recorded: Array<{ kind: string; traceId: string; runId: string }> = [];
  let clockCalls = 0;
  const events: OmegaVoiceTurnStreamEvent[] = [];
  for await (const event of streamOmegaVoiceTurn({
    speech: {
      id: "s", supports: ["audio", "text"],
      transcribe: async () => ({ text: "hi" }),
      synthesize: async ({ text }) => ({ audio: recordUtterance(text), format: "wav", contentType: "audio/wav" })
    },
    audio: recordUtterance("hi"),
    run: async () => "hello",
    latencySlo: { mouthToEarMs: 1 },
    clock: () => { clockCalls += 1; return 0; },
    traceSink: { record: (event) => { recorded.push(event); } },
    traceId: "trace_branch_desk",
    runId: "run_branch_desk"
  })) events.push(event);
  const completed = events.at(-1);
  assert.equal(completed?.kind, "voice.turn.completed");
  assert.equal(completed?.kind === "voice.turn.completed" ? completed.result.latencyDecision?.kind : "x", "PASS");
  assert.equal(clockCalls, 6, "a start and an end read per stage");
  assert.deepEqual(recorded.map(({ kind, traceId, runId }) => ({ kind, traceId, runId })), [
    { kind: "voice.latency.governed", traceId: "trace_branch_desk", runId: "run_branch_desk" }
  ]);
});

test("without transcribeStream, a streamed turn needs audio, not audioStream", async () => {
  const kinds: string[] = [];
  await assert.rejects(async () => {
    for await (const event of streamOmegaVoiceTurn({
      speech: { id: "plain", supports: ["audio", "text"], transcribe: async () => ({ text: "" }), synthesize: async () => ({ audio: new Uint8Array(), format: "wav", contentType: "audio/wav" }) },
      audioStream: utterance("hi"),
      run: async () => ""
    })) kinds.push(event.kind);
  }, /does not support streaming transcription/);
  assert.deepEqual(kinds.slice(-1), ["voice.turn.failed"]);
});
