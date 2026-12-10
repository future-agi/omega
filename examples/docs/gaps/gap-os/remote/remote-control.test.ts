// The remote-control wire contract, keyless: real signing and verification; the registry policy
// (skew and nonce reuse) is the example's own code.
import assert from "node:assert/strict";
import { test } from "node:test";
import { isRemoteControlDeviceProof } from "@omega/core";
import { main } from "./remote-control.ts";

test("the registry accepts one fresh signed request and refuses replays, edits and stale proofs", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { proof } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approve: accepted",
    "same request again: replayed",
    "payload changed: bad signature",
    "signed 5 minutes ago: stale",
    "pointer actions valid: true, false, false",
    "frame: true, with an extra field: false"
  ]);
  assert.ok(isRemoteControlDeviceProof(proof));
  assert.match(proof.signature, /^[A-Za-z0-9_-]{43}$/, "a base64url HMAC-SHA256");
});

test("the contract's version and bounds are the ones the page lists", async () => {
  const core = await import("@omega/core");
  assert.equal(core.REMOTE_CONTROL_SCHEMA_VERSION, "omega-remote-control/v1alpha");
  assert.equal(core.REMOTE_CONTROL_MAX_SESSION_MS, 5 * 60 * 1000);
  assert.equal(core.REMOTE_CONTROL_ENROLLMENT_TTL_MS, 5 * 60 * 1000);
  assert.equal(core.REMOTE_CONTROL_SIGNATURE_SKEW_MS, 60 * 1000);
  assert.equal(core.REMOTE_CONTROL_MAX_FRAME_BASE64_BYTES, 1_500_000);
  assert.equal(core.REMOTE_CONTROL_MAX_COMMAND_BATCH, 256);
  assert.equal(core.isRemoteControlId("x".repeat(129)), false, "ids are at most 128 characters");
  assert.equal(core.isRemoteControlTaskLabel("line one\nline two"), false, "no control characters in a label");
  assert.equal(core.isRemotePointerAction({ type: "wheel", x: 0.5, y: 0.5, deltaX: 0, deltaY: 20_001 }), false);
});
