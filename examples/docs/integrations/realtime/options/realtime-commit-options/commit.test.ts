import assert from "node:assert/strict";
import { test } from "node:test";
import { createRealtimeRoomDataChannelAdapter } from "@omega/core";
import { replyExchange, withReplay } from "@omega/core/testing";
import { FakeRoom } from "../../fake-room.ts";
import { main } from "./commit.ts";

const exchanges = () => [
  replyExchange("openai:gpt-4o-mini", { id: "01", toolCalls: [{ id: "call_1", name: "ticket_context", arguments: {} }] }),
  replyExchange("openai:gpt-4o-mini", { id: "02", text: "Your refund for T-512 is being processed." })
];

test("commit metadata is recorded on realtime.turn.committed and wins over the session's metadata in the run", async () => {
  const { result, requests } = await withReplay({ exchanges: exchanges() }, () => main());
  assert.deepEqual(result.recorded, { ticketId: "T-512", queue: "refunds" });
  assert.deepEqual(requests[1]!.view.toolResults.map((r) => JSON.parse(r.output)), [
    { ticketId: "T-512", queue: "refunds", turn: 1 }
  ]);
  assert.doesNotMatch(JSON.stringify(requests[0]!.body), /T-512/, "the metadata is not sent to the model");
});

test("a commit metadata key that names one of the session's own keys replaces it in the run", async () => {
  const { requests } = await withReplay({ exchanges: exchanges() }, () => main({ ticketId: "T-512", queue: "refunds", realtimeTurnIndex: 7 }));
  assert.equal(JSON.parse(requests[1]!.view.toolResults[0]!.output).turn, 7);
});

test("over the data channel, the command's metadata is the commit metadata, with the room's transport details added", async () => {
  const room = new FakeRoom();
  const adapter = createRealtimeRoomDataChannelAdapter({ room, allowedParticipantIdentities: ["caller"], agent: { id: "a", name: "A", instructions: "x", model: "m" }, topic: "omega.realtime" }).start();
  await room.send({ kind: "realtime.input.append", input: "hi" });
  await room.send({ id: "c1", kind: "realtime.turn.commit", metadata: { ticketId: "T-9" } });
  const committed = (await adapter.bridge.session.events()).find((e) => e.kind === "realtime.turn.committed")!;
  const metadata = committed.data.metadata as { ticketId: string; transport: { topic: string } };
  assert.equal(metadata.ticketId, "T-9");
  assert.equal(metadata.transport.topic, "omega.realtime");
});
