// The request id of a LangGraph-wire exchange: LangGraph's API server answers every response with `x-request-id`, the
// caller's own when it sent one. It carries no principal data and is only ever a header value this module has checked.

import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

const SAFE = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._:-";

/** Whether every character is one of `A-Za-z0-9._:-` (a membership test on a string literal, not a pattern read). */
const usable = (value: string): boolean => value.length >= 1 && value.length <= 128 && [...value].every((char) => SAFE.includes(char));

/**
 * The id for one LangGraph-wire request: the inbound `x-request-id` when it is a single value of 1 to 128 of
 * `A-Za-z0-9._:-`, otherwise a fresh UUID. An unusable or repeated inbound value is replaced, never echoed
 * (header injection and log forging).
 */
export function langgraphRequestId(req: Pick<IncomingMessage, "headers">): string {
  const inbound = req.headers["x-request-id"];
  return typeof inbound === "string" && usable(inbound) ? inbound : randomUUID();
}

/**
 * Sets this exchange's `x-request-id` response header once and returns it; a second call returns the same id.
 * Node merges the header into every later `writeHead`, so errors, streams and refusals carry it too.
 */
export function ensureLangGraphRequestId(req: Pick<IncomingMessage, "headers">, res: ServerResponse): string {
  const existing = res.getHeader("x-request-id");
  if (typeof existing === "string") return existing;
  const id = langgraphRequestId(req);
  res.setHeader("x-request-id", id);
  return id;
}
