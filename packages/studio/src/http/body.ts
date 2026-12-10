// Request bodies: read with a byte cap, parse as JSON, or drain unread.

import type { IncomingMessage } from "node:http";
import { StudioProtocolError } from "@omega/studio-protocol";
import type { StudioRouteContext } from "../routes/route.js";

/**
 * Set by omega serve's own channel clients on a run-create request to its private Studio port (the front removes it from
 * every outside request). With `trustedRunBodyBytes` set, such a request is read with that larger limit.
 */
export const STUDIO_TRUSTED_RUN_BODY_HEADER = "x-omega-run-body-limit";

/**
 * The byte limit for a run-create request body: the server's own, or `trustedRunBodyBytes` when this is omega serve, the
 * server has one, and the request carries exactly one trusted header with the value 1.
 */
export function studioRunBodyLimit({ req, state }: Pick<StudioRouteContext, "req" | "state">): number {
  if (state.trustedRunBodyBytes === undefined || !studioTrustedChannelRun({ req, state })) return state.maxBodyBytes;
  return Math.max(state.maxBodyBytes, state.trustedRunBodyBytes);
}

/** True when this is omega serve and the request carries exactly one trusted header with the value 1: a serve channel client's run. */
export function studioTrustedChannelRun({ req, state }: Pick<StudioRouteContext, "req" | "state">): boolean {
  if (state.identity?.mode !== "serve") return false;
  const raw = req.rawHeaders ?? [];
  const values: string[] = [];
  for (let index = 0; index < raw.length; index += 2) if (raw[index]!.toLowerCase() === STUDIO_TRUSTED_RUN_BODY_HEADER) values.push(raw[index + 1]!);
  return values.length === 1 && values[0] === "1";
}

export function drainRequest(req: IncomingMessage): Promise<void> {
  if (req.readableEnded || req.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      req.off("end", finish); req.off("close", finish); req.off("aborted", finish); req.off("error", finish);
      resolve();
    };
    req.once("end", finish); req.once("close", finish); req.once("aborted", finish); req.once("error", finish);
    req.resume();
  });
}

export async function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const length = req.headers["content-length"];
  if (typeof length === "string" && Number.isFinite(Number(length)) && Number(length) > maxBytes) {
    req.resume();
    throw new StudioProtocolError("body_too_large", `request body exceeds ${maxBytes} bytes`, 413);
  }
  return new Promise((resolve, reject) => {
    let bytes = 0; let settled = false; const chunks: Buffer[] = [];
    const cleanup = () => {
      req.off("data", onData); req.off("end", onEnd); req.off("error", onError); req.off("aborted", onAborted); req.off("close", onClose);
    };
    const finish = (outcome: { value: string } | { error: unknown }) => {
      if (settled) return;
      settled = true; cleanup();
      if ("error" in outcome) reject(outcome.error); else resolve(outcome.value);
    };
    const onData = (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.byteLength;
      if (bytes > maxBytes) {
        req.resume();
        finish({ error: new StudioProtocolError("body_too_large", `request body exceeds ${maxBytes} bytes`, 413) });
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = () => finish({ value: Buffer.concat(chunks).toString("utf8") });
    const onError = (error: Error) => finish({ error });
    const onAborted = () => finish({ error: new StudioProtocolError("invalid_request", "request body was aborted", 400) });
    const onClose = () => finish({ error: new StudioProtocolError("invalid_request", "request body was closed before completion", 400) });
    req.on("data", onData); req.once("end", onEnd); req.once("error", onError); req.once("aborted", onAborted); req.once("close", onClose);
  });
}

export function parseJsonBody(body: string): unknown {
  try { return JSON.parse(body || "{}"); }
  catch { throw new StudioProtocolError("invalid_request", "request body must be valid JSON"); }
}

export function decodePathSegment(value: string, what = "run id"): string {
  try { return decodeURIComponent(value); }
  catch { throw new StudioProtocolError("invalid_request", `${what} is not valid URL encoding`); }
}
