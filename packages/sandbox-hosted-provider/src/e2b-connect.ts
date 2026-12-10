/**
 * @module e2b-connect
 *
 * The slice of the Connect protocol (https://connectrpc.com/docs/protocol/) that E2B's in-sandbox
 * agent (envd) needs for running a command: `process.Process/Start` is a server-streaming call, sent
 * as `application/connect+json`. Each message in either direction is an envelope: one flag byte
 * (bit 0 = compressed, bit 1 = end-of-stream), a 4-byte big-endian length, then JSON.
 * Message shapes follow https://github.com/e2b-dev/E2B/blob/main/spec/envd/process/process.proto.
 */

/** Frame one JSON message as a Connect envelope. */
export function encodeEnvelope(message: unknown): Uint8Array {
  const payload = new TextEncoder().encode(JSON.stringify(message));
  const out = new Uint8Array(5 + payload.length);
  new DataView(out.buffer).setUint32(1, payload.length, false);
  out.set(payload, 5);
  return out;
}

/** One decoded envelope. */
export interface Envelope {
  readonly endStream: boolean;
  readonly message: Record<string, unknown>;
}

/** Split a full response body into envelopes. A truncated trailing frame is an error. */
export function decodeEnvelopes(body: Uint8Array): Envelope[] {
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const out: Envelope[] = [];
  let at = 0;
  while (at < body.length) {
    if (at + 5 > body.length) throw new Error("truncated Connect envelope header");
    const flags = body[at]!;
    const length = view.getUint32(at + 1, false);
    if (at + 5 + length > body.length) throw new Error("truncated Connect envelope body");
    if ((flags & 1) !== 0) throw new Error("compressed Connect envelope not supported");
    const text = new TextDecoder().decode(body.subarray(at + 5, at + 5 + length));
    out.push({ endStream: (flags & 2) !== 0, message: text.length === 0 ? {} : (JSON.parse(text) as Record<string, unknown>) });
    at += 5 + length;
  }
  return out;
}

/** What a finished `Start` stream said. */
export interface StartOutcome {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** The stream ended with a Connect error instead of an `end` event. */
  readonly error?: { readonly code: string; readonly message: string };
}

/** One `Start` stream message (PPOLL-SANDBOX-b: every field read as the service sent it, never from `Object.prototype`). */
interface ProcessMessageJson {
  readonly event?: ProcessEventJson;
}

interface ProcessEventJson {
  readonly data?: ProcessDataJson;
  readonly end?: ProcessEndJson;
}

interface ProcessDataJson {
  readonly stdout?: string;
  readonly stderr?: string;
}

interface ProcessEndJson {
  readonly exitCode?: number;
  readonly error?: string;
}

/** The end-of-stream message: a Connect error when the call failed. */
interface EndStreamJson {
  readonly error?: ConnectErrorJson;
}

interface ConnectErrorJson {
  readonly code?: string;
  readonly message?: string;
}

/** Fold the envelopes of one `Start` call into its output and exit code. proto3 JSON omits zero values, so a missing `exitCode` is 0. */
export function foldStart(envelopes: readonly Envelope[]): StartOutcome {
  const decoder = (): TextDecoder => new TextDecoder();
  const out: Uint8Array[] = [];
  const err: Uint8Array[] = [];
  let exitCode: number | undefined;
  let error: StartOutcome["error"];
  for (const { endStream, message } of envelopes) {
    if (endStream) {
      const failure = ownField(message as EndStreamJson, "error");
      if (failure !== undefined) error = { code: ownField(failure, "code") ?? "unknown", message: ownField(failure, "message") ?? "" };
      continue;
    }
    const event = ownField(message as ProcessMessageJson, "event"), data = ownFieldOf(event, "data"), end = ownFieldOf(event, "end");
    if (ownFieldOf(data, "stdout") !== undefined) out.push(Buffer.from(ownFieldOf(data, "stdout")!, "base64"));
    if (ownFieldOf(data, "stderr") !== undefined) err.push(Buffer.from(ownFieldOf(data, "stderr")!, "base64"));
    if (end !== undefined) exitCode = ownField(end, "exitCode") ?? 0;
  }
  return {
    exitCode: exitCode ?? (error === undefined ? 0 : 1),
    stdout: decoder().decode(Buffer.concat(out)),
    stderr: decoder().decode(Buffer.concat(err)),
    ...(error === undefined ? {} : { error })
  };
}
// PPOLL-SANDBOX-b: the stream's messages as the service sent them.
import { ownField } from "./own-fields.js";
import { ownFieldOf } from "./own-request.js";
