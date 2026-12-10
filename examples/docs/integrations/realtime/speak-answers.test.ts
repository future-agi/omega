// The agent answers a caller's spoken question out loud: the speech fake transcribes the "audio"
// (the words' bytes) and synthesizes the answer back as its bytes, so the test can read what the
// speaker played.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { FakeRoom } from "./fake-room.ts";
import { answerOutLoud, type Speaker } from "./speak-answers.ts";
import { recordUtterance, withSpeechApi } from "./speech-fake.ts";

const ANSWER = "Order 88 ships tomorrow.";
const exchanges = [replyExchange("openai:gpt-4o-mini", { id: "01", text: ANSWER }, { userIncludes: ["where is order 88"] })];

function recordingSpeaker() {
  const played: { text: string; contentType: string }[] = [];
  let stops = 0;
  const speaker: Speaker = {
    async play(audio, contentType) { played.push({ text: new TextDecoder().decode(audio), contentType }); },
    stop() { stops += 1; }
  };
  return { speaker, played, stops: () => stops };
}

const question = { id: "c2", kind: "realtime.input.append", part: { type: "audio", data: Buffer.from(recordUtterance("where is order 88")).toString("base64"), mimeType: "audio/wav" } } as const;

test("a spoken question is transcribed, answered, and the answer is synthesized and played", async () => {
  const room = new FakeRoom();
  const { speaker, played } = recordingSpeaker();
  const { result } = await withReplay({ exchanges }, () => withSpeechApi(async () => {
    answerOutLoud(room, speaker);
    await room.send({ id: "c1", kind: "realtime.session.start" });
    await room.send(question);
    await room.send({ id: "c3", kind: "realtime.turn.commit" });
  }));
  assert.deepEqual(result.calls.map((call) => call.api), ["transcriptions", "speech"]);
  assert.deepEqual([result.calls[1]?.fields.input, result.calls[1]?.fields.response_format], [ANSWER, "wav"]);
  assert.deepEqual(played, [{ text: ANSWER, contentType: "audio/wav" }]);
  assert.ok(room.published.some((m) => m.kind === "realtime.turn.result"), "the text answer is published too");
});

test("a realtime.response.interrupt command stops the speaker", async () => {
  const room = new FakeRoom();
  const recorder = recordingSpeaker();
  await withReplay({ exchanges: [] }, async () => {
    answerOutLoud(room, recorder.speaker);
    await room.send({ id: "c1", kind: "realtime.session.start" });
    await room.send({ id: "c9", kind: "realtime.response.interrupt", reason: "caller spoke" });
  });
  assert.equal(recorder.stops(), 1);
});

test("a failed synthesis: the text answer is published, then the commit is answered with realtime.command.error", async () => {
  const room = new FakeRoom();
  const { speaker, played } = recordingSpeaker();
  const textExchanges = [replyExchange("openai:gpt-4o-mini", { id: "01", text: ANSWER }, { userIncludes: ["Where is order 88?"] })];
  await withReplay({ exchanges: textExchanges }, () => withSpeechApi(async () => {
    answerOutLoud(room, speaker);
    await room.send({ id: "c1", kind: "realtime.session.start" });
    await room.send({ id: "c2", kind: "realtime.input.append", input: "Where is order 88?" });
    await room.send({ id: "c3", kind: "realtime.turn.commit" });
  }, { failWith: { status: 503, body: "busy" } }));
  assert.deepEqual(played, []);
  const answers = room.published.filter((m) => m.requestId === "c3").map((m) => m.kind);
  assert.deepEqual(answers, ["realtime.turn.result", "realtime.command.error"]);
  const error = room.published.at(-1)?.error;
  assert.equal(error?.code, "realtime_command_failed");
  assert.match(String(error?.message), /synthesize failed: 503/);
});
