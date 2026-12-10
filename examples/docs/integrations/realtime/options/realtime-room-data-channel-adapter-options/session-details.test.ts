import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeRoom } from "../../fake-room.ts";
import { main } from "./session-details.ts";

test("dispatch, job, transportStats and transportStatsWindowSize reach the adapter's session", async () => {
  const { dispatch, job, stats, transport } = await main(new FakeRoom());
  assert.deepEqual(dispatch, { id: "dispatch-9" });
  assert.deepEqual(job, { id: "job-3" });
  assert.deepEqual(stats, [{ latencyMs: 80 }]);
  const descriptor = transport as { id: string; requiredEnv: string[] };
  assert.equal(descriptor.id, "realtime.room");
  assert.deepEqual(descriptor.requiredEnv, ["OMEGA_REALTIME_ROOM_URL", "OMEGA_REALTIME_ROOM_API_KEY", "OMEGA_REALTIME_ROOM_API_SECRET"]);
});
