// The kit's credential options and requiredMediaSources, asserted on its gates and its report.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createEnvironmentOmegaSecretProvider } from "@omega/core";
import { FakeRoom } from "../../fake-room.ts";
import { certifyFromSecrets, certifyResolved, deskRoom } from "./kit-credentials.ts";

const gate = (result: { report: { gates: readonly { id: string; status: string }[] } }, id: string) =>
  result.report.gates.find((g) => g.id === id)?.status;

test("with secretProvider, the kit resolves the credentials itself, stamped with credentialOptions' times", async () => {
  const result = await certifyFromSecrets(new FakeRoom(), { ROOM_API_KEY: "a-realistic-room-key" });
  assert.equal(gate(result, "credential_readiness"), "passed");
  const resolution = result.report.credentialResolution;
  assert.equal(resolution?.records[0]?.evidence.resolvedAt, "2026-09-25T09:00:00.000Z");
  assert.equal(resolution?.leaseEvaluation.evaluatedAt, "2026-09-25T09:00:01.000Z");
  assert.equal(JSON.stringify(result).includes("a-realistic-room-key"), false, "the value is not in the result");
});

test("requiredMediaSources: 1 fails media_sources on a binding with no media", async () => {
  const result = await certifyFromSecrets(new FakeRoom(), { ROOM_API_KEY: "a-realistic-room-key" });
  assert.equal(gate(result, "media_sources"), "failed");
  assert.equal(result.ready, false);
});

test("credentialResolution wins over secretProvider: the kit checks the resolution it was given", async (t) => {
  const saved = process.env.ROOM_API_KEY;
  delete process.env.ROOM_API_KEY;
  t.after(() => { if (saved !== undefined) process.env.ROOM_API_KEY = saved; });
  const ready = await deskRoom.resolveCredentials(createEnvironmentOmegaSecretProvider({ env: { ROOM_API_KEY: "a-realistic-room-key" } }));
  const result = await certifyResolved(ready);
  assert.equal(result.credentialStatus, "ready", "the environment, which lacks ROOM_API_KEY, was not read");
  assert.equal(gate(result, "credential_readiness"), "passed");
});
