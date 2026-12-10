import { describe, expect, it } from "vitest";

import {
  REMOTE_CONTROL_SCHEMA_VERSION,
  isRemoteControlDeviceProof,
  isRemoteControlFrame,
  isRemoteControlFrameBase64,
  isRemoteControlId,
  isRemoteControlTaskLabel,
  isRemotePointerAction,
  signRemoteControlDeviceRequest,
  verifyRemoteControlDeviceRequest,
  type RemoteControlDeviceSignatureInput
} from "./index.js";

describe("remote-control wire contract", () => {
  it("keeps the versioned protocol and strict bounded identifiers", () => {
    expect(REMOTE_CONTROL_SCHEMA_VERSION).toBe("omega-remote-control/v1alpha");
    expect(isRemoteControlId("device_1-a")).toBe(true);
    expect(isRemoteControlId("")).toBe(false);
    expect(isRemoteControlId("x".repeat(129))).toBe(false);
    expect(isRemoteControlTaskLabel("Prepare release")).toBe(true);
    expect(isRemoteControlTaskLabel("bad\nlabel")).toBe(false);
  });

  it("accepts only exact normalized pointer actions", () => {
    expect(isRemotePointerAction({ type: "move", x: 0, y: 0.999 })).toBe(true);
    expect(isRemotePointerAction({ type: "click", x: 0.25, y: 0.75, button: "left" })).toBe(true);
    expect(isRemotePointerAction({ type: "wheel", x: 0.5, y: 0.5, deltaX: -20_000, deltaY: 20_000 })).toBe(true);
    expect(isRemotePointerAction({ type: "move", x: 1, y: 0.5 })).toBe(false);
    expect(isRemotePointerAction({ type: "move", x: 0.5, y: 0.5, shell: "id" })).toBe(false);
    expect(isRemotePointerAction({ type: "wheel", x: 0.5, y: 0.5, deltaX: 0, deltaY: 20_001 })).toBe(false);
  });

  it("validates canonical ephemeral frame payloads", () => {
    const frame = { contentType: "image/png", base64: "aGVsbG8=" };
    expect(isRemoteControlFrameBase64(frame.base64)).toBe(true);
    expect(isRemoteControlFrame(frame)).toBe(true);
    expect(isRemoteControlFrame({ ...frame, storedAt: 1 })).toBe(false);
    expect(isRemoteControlFrame({ ...frame, contentType: "image/gif" })).toBe(false);
    expect(isRemoteControlFrameBase64("not-base64")).toBe(false);
  });

  it("signs canonical request fields and verifies only the exact operation and payload", () => {
    const key = "test-device-key";
    const input: RemoteControlDeviceSignatureInput = {
      deviceId: "device-1",
      nonce: "nonce-1",
      timestamp: 1_000,
      operation: "approve",
      payload: { approved: true, sessionId: "session-1" }
    };
    const reordered: RemoteControlDeviceSignatureInput = {
      operation: "approve",
      timestamp: 1_000,
      nonce: "nonce-1",
      deviceId: "device-1",
      payload: { sessionId: "session-1", approved: true }
    };
    const signature = signRemoteControlDeviceRequest(key, input);
    expect(signRemoteControlDeviceRequest(key, reordered)).toBe(signature);

    const proof = {
      deviceId: input.deviceId,
      nonce: input.nonce,
      timestamp: input.timestamp,
      signature
    };
    expect(isRemoteControlDeviceProof(proof)).toBe(true);
    expect(verifyRemoteControlDeviceRequest(key, proof, "approve", input.payload)).toBe(true);
    expect(verifyRemoteControlDeviceRequest(key, proof, "stop", input.payload)).toBe(false);
    expect(verifyRemoteControlDeviceRequest(key, proof, "approve", { sessionId: "session-1", approved: false })).toBe(false);
    expect(verifyRemoteControlDeviceRequest(key, { ...proof, signature: "x".repeat(43) }, "approve", input.payload)).toBe(false);
  });
});
