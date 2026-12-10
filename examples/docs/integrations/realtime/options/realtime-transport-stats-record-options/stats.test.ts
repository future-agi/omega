import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OmegaRealtimeSession,
  OmegaRuntime,
  ProviderRegistry,
  createProviderFromModel,
  createRealtimeRoomDataChannelAdapter
} from "@omega/core";
import { FakeRoom } from "../../fake-room.ts";
import { settle, withHangingModel } from "../../hanging-model.ts";
import { main } from "./stats.ts";

const agent = { id: "desk", name: "Desk", instructions: "x", model: "openai:gpt-4o-mini" };

test("source defaults to transport; source and metadata are recorded with the batch, which joins the window", async () => {
  const { polled, reported, window } = await main();
  assert.equal(polled.source, "transport");
  assert.equal(polled.metadata, undefined);
  assert.equal(reported.source, "client-report");
  assert.deepEqual(reported.metadata, { region: "eu-west" });
  assert.equal((reported.transportStats as unknown[]).length, 2);
  assert.equal(reported.totalSamples, 3);
  assert.equal(reported.turnId, undefined, "no turn was running");
  assert.deepEqual(window.map((sample) => sample.latencyMs), [90, 140, 60]);
});

test("while a turn runs, the stats event carries its turnId", async () => {
  const { result } = await withHangingModel(async () => {
    const session = new OmegaRealtimeSession({
      agent,
      runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(createProviderFromModel(agent.model)) })
    });
    await session.appendInput("hi");
    const answer = session.commitTurn();
    await settle();
    const event = await session.recordTransportStats({ latencyMs: 300 });
    await session.interrupt("done");
    await answer.catch(() => undefined);
    return event;
  });
  assert.match(String(result.data.turnId), /^rt_turn/);
});

test("an empty batch throws", async () => {
  const session = new OmegaRealtimeSession({ agent });
  await assert.rejects(session.recordTransportStats([]), /must include at least one snapshot/);
});

test("over the data channel, the command's source is kept as given, and defaults to transport", async () => {
  const room = new FakeRoom();
  const adapter = createRealtimeRoomDataChannelAdapter({ room, allowedParticipantIdentities: ["caller"], agent, topic: "omega.realtime" }).start();
  await room.send({ kind: "realtime.transport.stats", stats: { latencyMs: 80 } });
  await room.send({ kind: "realtime.transport.stats", stats: [{ latencyMs: 81 }], source: "livekit-stats" });
  const sources = (await adapter.bridge.session.events())
    .filter((e) => e.kind === "realtime.transport.stats")
    .map((e) => e.data.source);
  assert.deepEqual(sources, ["transport", "livekit-stats"]);
});
