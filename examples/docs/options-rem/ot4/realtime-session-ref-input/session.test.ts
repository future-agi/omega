// What createRealtimeSessionRef does with each RealtimeSessionRefInput field.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRealtimeSessionRef } from "@omega/core";
import { main } from "./session.ts";

test("participant ids are trimmed and deduplicated; blank text and empty lists are dropped", () => {
  const { call, quiet } = main();
  assert.deepEqual(call, {
    protocol: "omega-realtime-session-ref/v0",
    id: "call-3",
    provider: "livekit",
    roomId: "room-12",
    roomName: "Support line",
    jobId: "job-5",
    dispatchId: "dispatch-9",
    status: "active",
    participantIds: ["caller", "agent"],
    processId: "proc-7",
    startedAt: "2026-09-25T09:00:00.000Z",
    endedAt: "2026-09-25T09:04:00.000Z",
    metadata: { language: "en" }
  });
  assert.deepEqual(quiet, { protocol: "omega-realtime-session-ref/v0", id: "call-4" });
});

test("a receipt's subject carries the reference as given", () => {
  const { call, receipt } = main();
  assert.deepEqual(receipt.subject.realtimeSessionRef, call);
});

test("id is required; the times are not checked", () => {
  assert.throws(() => createRealtimeSessionRef({ id: " " }), /^Error: id is required\.$/);
  const backwards = createRealtimeSessionRef({ id: "c", startedAt: "2026-09-25T10:00:00Z", endedAt: "2026-09-25T09:00:00Z" });
  assert.equal(backwards.endedAt, "2026-09-25T09:00:00Z");
});
