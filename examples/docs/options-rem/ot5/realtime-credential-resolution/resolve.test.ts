// resolvedAt is recorded on each resolved credential and evaluatedAt on the lease evaluation; under
// maxAgeMs their gap decides ready or blocked, an unparsable resolvedAt blocks, both default to now,
// and without an age rule the times are only recorded.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createEnvironmentOmegaSecretProvider } from "@omega/core";
import { createOmegaRoomRealtimeProvider } from "@omega/realtime-room-provider";
import { main } from "./resolve.ts";

test("credential resolution options", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const room = await main();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "30 s old   ready    age passed; resolvedAt 2026-09-25T09:00:00Z",
    "5 min old  blocked  age failed; resolvedAt 2026-09-25T09:00:00Z",
    "defaults   ready    age passed",
    "not a time blocked  age failed; resolvedAt yesterday"
  ]);
  const secrets = createEnvironmentOmegaSecretProvider({ env: { ROOM_API_KEY: "test-room-key" } });
  const pinned = await room.resolveCredentials(secrets, { evaluatedAt: "2026-09-25T09:00:30.000Z" });
  assert.equal(pinned.leaseEvaluation.evaluatedAt, "2026-09-25T09:00:30.000Z");
  const now = await room.resolveCredentials(secrets);
  assert.ok(Math.abs(Date.parse(now.records[0]!.evidence.resolvedAt!) - Date.now()) < 60_000);
  assert.ok(Math.abs(Date.parse(now.leaseEvaluation.evaluatedAt) - Date.now()) < 60_000);
});

test("a missing secret records no resolvedAt; with no age rule the times change nothing", async () => {
  const empty = createEnvironmentOmegaSecretProvider({ env: {} });
  const plain = createOmegaRoomRealtimeProvider({
    credentials: [{ id: "apiKey", use: "api_key", reference: { name: "ROOM_API_KEY" } }]
  });
  const missing = await plain.resolveCredentials(empty, { resolvedAt: "2026-09-25T09:00:00.000Z" });
  assert.equal(missing.records[0]!.evidence.resolvedAt, undefined);
  assert.equal(missing.status, "blocked");
  const secrets = createEnvironmentOmegaSecretProvider({ env: { ROOM_API_KEY: "test-room-key" } });
  const old = await plain.resolveCredentials(secrets, { resolvedAt: "2020-01-01T00:00:00.000Z" });
  assert.equal(old.status, "ready");
});
