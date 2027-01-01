// The voice agent tutorial's challenge solutions, each run keyless and checked for what it must show.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange, withReplay } from "@future-agi/omega-core/testing";
import { MISSION, MISSION_ANSWER, SOMA, SOMA_ANSWER, hoursExchanges } from "../checkpoint.ts";
import { FakeRoom, FakeSpeaker, recordUtterance, simulatedClock, withAudioApi } from "../fakes.ts";
import { main as secondTool } from "./01-branch-address.ts";
import { main as timeStreamedTurn } from "./02-time-a-streamed-turn.ts";
import { main as callerAndSupervisor } from "./03-caller-and-supervisor.ts";

test("challenge 1: both tools are offered, and the address comes from branch_address", async (t) => {
  t.mock.method(console, "log", () => {});
  const answer = "The Soma branch is at 90 Folsom Street.";
  const { result, requests } = await withReplay({
    exchanges: [
      replyExchange(MODELS.openai, {
        id: "1",
        toolCalls: [{ id: "call_1", name: "branch_address", arguments: { branch: "soma" } }]
      }, { tools: ["branch_hours", "branch_address"], userIncludes: ["Where is the Soma branch?"] }),
      replyExchange(MODELS.openai, { id: "2", text: answer }, { toolResultIncludes: ["90 Folsom Street"] })
    ]
  }, () => secondTool());
  assert.equal(result.content, answer);
  assert.deepEqual(result.toolResults.map((call) => call.name), ["branch_address"]);
  assert.equal(requests[0]!.view.system.includes("branch_address"), true);
});

test("challenge 2: the streamed turn's stages are timed from its events and judged", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const clock = simulatedClock();
  const timing = { clock, sttMs: 180, ttsMs: 240, modelMs: [475, 475] };
  const { result } = await withReplay(
    { exchanges: hoursExchanges(MODELS.openai, "soma", SOMA, SOMA_ANSWER) },
    () => withAudioApi(() => timeStreamedTurn(recordUtterance(SOMA), clock.now), timing)
  );
  assert.deepEqual([result.result.kind, result.result.offendingStage], ["DEGRADE", "llm"]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ["DEGRADE: stt 180 ms, llm 950 ms, tts 240 ms"]);
});

test("challenge 3: the caller and the supervisor drive the agent and receive every data-channel answer; anyone else gets none there, and the answer is still spoken", async () => {
  const room = new FakeRoom();
  const speaker = new FakeSpeaker();
  await withReplay(
    { exchanges: hoursExchanges(MODELS.openai, "mission", MISSION, MISSION_ANSWER) },
    () => withAudioApi(async () => {
      callerAndSupervisor(room, speaker);
      await room.send({ id: "x1", kind: "realtime.session.start" }, "intruder");
      assert.equal(room.published.length, 0, "the intruder's command is dropped");
      await room.send({ id: "s1", kind: "realtime.session.start" }, "supervisor");
      await room.send({ id: "c2", kind: "realtime.input.append", input: MISSION }, "caller");
      await room.send({ id: "c3", kind: "realtime.turn.commit" }, "caller");
    })
  );
  assert.deepEqual(room.published.filter((m) => m.kind !== "realtime.event").map((m) => m.requestId), ["s1", "c2", "c3"]);
  assert.ok(room.publishOptions.length > 0);
  for (const options of room.publishOptions) {
    assert.deepEqual(options?.destinationIdentities, ["caller", "supervisor"], "every data-channel answer goes to both, and only to them");
  }
  // The speaker is not the data channel: on LiveKit its track reaches everyone whose token can subscribe.
  assert.deepEqual(speaker.played.map((p) => p.text), [MISSION_ANSWER], "the answer is still spoken");
});
