/**
 * Versioned, transport-neutral remote-control wire contract.
 *
 * Registry state and policy are server-owned. This module is limited to the DTOs, bounds,
 * validation, and signing primitives needed by remote-control clients and drivers.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { OMEGA_REMOTE_CONTROL_PROTOCOL } from "../contracts/protocols.js";

export const REMOTE_CONTROL_SCHEMA_VERSION = OMEGA_REMOTE_CONTROL_PROTOCOL;
export const REMOTE_CONTROL_MAX_SESSION_MS = 5 * 60 * 1000;
export const REMOTE_CONTROL_ENROLLMENT_TTL_MS = 5 * 60 * 1000;
export const REMOTE_CONTROL_SIGNATURE_SKEW_MS = 60 * 1000;
export const REMOTE_CONTROL_MAX_FRAME_BASE64_BYTES = 1_500_000;
/** Maximum number of commands a driver accepts in one poll response. */
export const REMOTE_CONTROL_MAX_COMMAND_BATCH = 256;

export type RemotePointerButton = "left" | "right" | "middle";

/** Coordinates are normalized to the selected display: 0 <= x,y < 1. */
export type RemotePointerAction =
  | { readonly type: "move"; readonly x: number; readonly y: number }
  | { readonly type: "click"; readonly x: number; readonly y: number; readonly button: RemotePointerButton }
  | { readonly type: "wheel"; readonly x: number; readonly y: number; readonly deltaX: number; readonly deltaY: number };

export type RemoteSessionState = "pending_approval" | "active" | "denied" | "stopped" | "expired";

export interface RemoteControlDeviceProof {
  readonly deviceId: string;
  readonly nonce: string;
  readonly timestamp: number;
  readonly signature: string;
}

/** Canonical fields covered by a device request signature. */
export interface RemoteControlDeviceSignatureInput {
  readonly deviceId: string;
  readonly nonce: string;
  readonly timestamp: number;
  readonly operation: string;
  readonly payload?: unknown;
}

export interface RemoteControlEnrollment {
  readonly enrollmentId: string;
  readonly challenge: string;
  readonly expiresAt: string;
}

export interface RemoteControlEnrollmentResult {
  readonly deviceId: string;
  /** Delivered once to the enrolled endpoint. This is never an operator/API credential. */
  readonly deviceHmacKey: string;
  readonly ownerAccountId: string;
}

export interface RemoteControlSessionRequest {
  readonly durationMs?: number;
  readonly taskId: string;
  readonly taskLabel?: string;
}

export interface RemoteControlSession {
  readonly sessionId: string;
  readonly deviceId: string;
  readonly ownerAccountId: string;
  readonly taskId: string;
  readonly taskLabel?: string;
  readonly state: RemoteSessionState;
  readonly expiresAt: string;
}

export type RemoteControlCommand =
  | {
      readonly kind: "session-request";
      readonly sessionId: string;
      readonly ownerAccountId: string;
      readonly taskId: string;
      readonly taskLabel?: string;
      /** The endpoint must reject commands for this session at or after this instant. */
      readonly expiresAt: string;
    }
  | {
      readonly kind: "pointer";
      readonly sessionId: string;
      /** Repeated so delayed or reordered commands cannot extend a session. */
      readonly expiresAt: string;
      readonly action: RemotePointerAction;
    }
  | { readonly kind: "stop"; readonly sessionId: string };

export type RemoteControlFrameContentType = "image/jpeg" | "image/png";

export interface RemoteControlFrame {
  readonly contentType: RemoteControlFrameContentType;
  readonly base64: string;
}

export interface RemoteControlReceipt {
  readonly receiptId: string;
  readonly at: string;
  readonly ownerAccountId: string;
  readonly deviceId: string;
  readonly sessionId?: string;
  readonly event: "enrolled" | "session_requested" | "approved" | "denied" | "pointer_queued" | "stopped" | "expired" | "revoked" | "disconnected";
  readonly actionType?: RemotePointerAction["type"];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function isRemoteCoordinate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value < 1;
}

export function isRemoteControlId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

export function isRemoteControlTaskLabel(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 240 && !/[\u0000-\u001f\u007f]/.test(value);
}

export function isRemoteControlDeviceSignature(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

export function isRemoteControlDeviceProof(value: unknown): value is RemoteControlDeviceProof {
  return isRecord(value) && exactKeys(value, ["deviceId", "nonce", "timestamp", "signature"]) &&
    isRemoteControlId(value.deviceId) && isRemoteControlId(value.nonce) &&
    Number.isSafeInteger(value.timestamp) && isRemoteControlDeviceSignature(value.signature);
}

export function isRemotePointerAction(value: unknown): value is RemotePointerAction {
  if (!isRecord(value) || !isRemoteCoordinate(value.x) || !isRemoteCoordinate(value.y)) return false;
  if (value.type === "move") return exactKeys(value, ["type", "x", "y"]);
  if (value.type === "click") {
    return exactKeys(value, ["type", "x", "y", "button"]) &&
      (value.button === "left" || value.button === "right" || value.button === "middle");
  }
  return value.type === "wheel" && exactKeys(value, ["type", "x", "y", "deltaX", "deltaY"]) &&
    typeof value.deltaX === "number" && Number.isFinite(value.deltaX) && Math.abs(value.deltaX) <= 20_000 &&
    typeof value.deltaY === "number" && Number.isFinite(value.deltaY) && Math.abs(value.deltaY) <= 20_000;
}

export function isRemoteControlFrameBase64(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 ||
    value.length > REMOTE_CONTROL_MAX_FRAME_BASE64_BYTES || value.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return false;
  try {
    return Buffer.from(value, "base64").toString("base64") === value;
  } catch {
    return false;
  }
}

export function isRemoteControlFrame(value: unknown): value is RemoteControlFrame {
  return isRecord(value) && exactKeys(value, ["contentType", "base64"]) &&
    (value.contentType === "image/jpeg" || value.contentType === "image/png") &&
    isRemoteControlFrameBase64(value.base64);
}

function canonical(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value !== "object") throw new TypeError("Remote-control signature payload must be JSON-compatible");
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
}

/** Sign the exact endpoint request data. Operators must never call this with their API keys. */
export function signRemoteControlDeviceRequest(
  deviceHmacKey: string,
  input: RemoteControlDeviceSignatureInput
): string {
  if (deviceHmacKey.length === 0) throw new TypeError("A device HMAC key is required");
  return createHmac("sha256", deviceHmacKey).update(canonical(input)).digest("base64url");
}

/**
 * Verify the cryptographic proof for one endpoint operation.
 * Timestamp freshness and nonce replay checks remain registry policy and are not performed here.
 */
export function verifyRemoteControlDeviceRequest(
  deviceHmacKey: string,
  proof: unknown,
  operation: string,
  payload?: unknown
): proof is RemoteControlDeviceProof {
  if (!isRemoteControlDeviceProof(proof)) return false;
  let expected: string;
  try {
    expected = signRemoteControlDeviceRequest(deviceHmacKey, {
      deviceId: proof.deviceId,
      nonce: proof.nonce,
      timestamp: proof.timestamp,
      operation,
      ...(payload === undefined ? {} : { payload })
    });
  } catch {
    return false;
  }
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(proof.signature, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}
