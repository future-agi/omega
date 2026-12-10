// The remote-control wire contract, both ends: an enrolled device signs each request with its own
// key, and the registry you run checks the signature, the clock skew and nonce reuse before it
// acts. Pointer actions and screen frames are validated against the contract's exact shapes.
import { randomBytes } from "node:crypto";
import {
  REMOTE_CONTROL_SIGNATURE_SKEW_MS,
  isRemoteControlFrame,
  isRemotePointerAction,
  signRemoteControlDeviceRequest,
  verifyRemoteControlDeviceRequest,
  type RemoteControlDeviceProof,
  type RemoteControlEnrollmentResult
} from "@omega/core";

export async function main(now = Date.parse("2026-09-27T09:00:00Z")) {
  const enrolled: RemoteControlEnrollmentResult = { // (1)
    deviceId: "laptop-7",
    deviceHmacKey: randomBytes(32).toString("base64url"),
    ownerAccountId: "acct-ana"
  };
  const { deviceId, deviceHmacKey } = enrolled;

  const sign = (operation: string, payload: unknown, nonce: string, timestamp = now) => {
    const input = { deviceId, nonce, timestamp, operation, payload };
    const signature = signRemoteControlDeviceRequest(deviceHmacKey, input); // (2)
    return { deviceId, nonce, timestamp, signature } satisfies RemoteControlDeviceProof;
  };

  const seenNonces = new Set<string>();
  const registry = (proof: RemoteControlDeviceProof, operation: string, payload: unknown) => {
    if (!verifyRemoteControlDeviceRequest(deviceHmacKey, proof, operation, payload)) {
      return "bad signature";
    }
    if (Math.abs(now - proof.timestamp) > REMOTE_CONTROL_SIGNATURE_SKEW_MS) return "stale"; // (3)
    if (seenNonces.has(proof.nonce)) return "replayed";
    seenNonces.add(proof.nonce);
    return "accepted";
  };

  const approval = { sessionId: "sess-1", approved: true };
  const proof = sign("approve", approval, "n-1");
  console.log(`approve: ${registry(proof, "approve", approval)}`);
  console.log(`same request again: ${registry(proof, "approve", approval)}`);
  const other = { ...approval, sessionId: "sess-2" };
  console.log(`payload changed: ${registry(sign("approve", approval, "n-2"), "approve", other)}`);
  const late = sign("stop", {}, "n-3", now - 5 * 60_000);
  console.log(`signed 5 minutes ago: ${registry(late, "stop", {})}`);

  const actions = [
    { type: "click", x: 0.42, y: 0.18, button: "left" },
    { type: "move", x: 1, y: 0.5 }, // (4)
    { type: "move", x: 0.5, y: 0.5, shell: "rm -rf /" }
  ];
  console.log(`pointer actions valid: ${actions.map((a) => isRemotePointerAction(a)).join(", ")}`);
  const frame = { contentType: "image/png", base64: Buffer.from("frame-bytes").toString("base64") };
  const extra = isRemoteControlFrame({ ...frame, storedAt: 1 });
  console.log(`frame: ${isRemoteControlFrame(frame)}, with an extra field: ${extra}`);
  return { proof };
}

if (process.argv[1] === import.meta.filename) await main();
