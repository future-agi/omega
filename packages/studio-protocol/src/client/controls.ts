// The client side of decisions, receipts and breakpoints: one concern. Browser-safe (fetch only, type-only
// imports); every call goes through a StudioClient, so it carries the page's token and a refusal arrives as a
// StudioClientError with the server's code and details (`interrupt_already_resolved` names the winning receipt).

import type {
  StudioInterrupt, StudioInterruptList, StudioInterruptResolved, StudioInterruptResolveRequest, StudioRunBreakpoints,
  StudioInterruptsResolved, StudioInterruptsResolveRequest
} from "../interrupt.js";
import type { StudioReceiptList, StudioReceiptVerification } from "../receipt.js";
import type { StudioBreakpoints } from "../run.js";
import type { StudioEventStream } from "./sse.js";
import type { StudioClient, StudioStreamHandlers } from "./client.js";

/** Optional status, run and thread filters for listing decisions and breakpoint pauses. */
export interface StudioInterruptQuery {
  /** `pending` (default), `resolved`, `withdrawn` or `all`. */
  readonly status?: "pending" | "resolved" | "withdrawn" | "all";
  readonly runId?: string;
  readonly threadId?: string;
}

/** Response timing and idempotency options for submitting an interrupt decision. */
export interface StudioResolveOptions {
  /** Answer 202 once the decision is recorded and the run carries on (its stream shows the rest). */
  readonly background?: boolean;
  /** Replaying the same key returns the same receipt and decides nothing again (kept 24 hours). */
  readonly idempotencyKey?: string;
}

/** Optional run, thread, interrupt and result-count filters for local decision receipts. */
export interface StudioReceiptQuery {
  readonly runId?: string;
  readonly threadId?: string;
  readonly interruptId?: string;
  readonly limit?: number;
}

const enc = encodeURIComponent;

function query(values: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) if (value !== undefined) params.set(name, String(value));
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
}

/** List interrupts matching the filters; an omitted status selects pending pauses. */
export function listInterrupts(api: StudioClient, filter: StudioInterruptQuery = {}): Promise<StudioInterruptList> {
  return api.send("GET", `/studio/v1/interrupts${query({ status: Object.hasOwn(filter, "status") ? filter.status : undefined, runId: filter.runId, threadId: filter.threadId })}`);
}

/** Read one interrupt, including its current status and any recorded resolution. */
export function getInterrupt(api: StudioClient, interruptId: string): Promise<StudioInterrupt> {
  return api.send("GET", `/studio/v1/interrupts/${enc(interruptId)}`);
}

/** Submit a decision and return its receipt; a competing resolution is reported as a client error. */
export function resolveInterrupt(
  api: StudioClient, interruptId: string, request: StudioInterruptResolveRequest, options: StudioResolveOptions = {}
): Promise<StudioInterruptResolved> {
  return api.send("POST", `/studio/v1/interrupts/${enc(interruptId)}/resolve`, request, {
    ...(options.background === true ? { prefer: "respond-async" } : {}),
    ...(options.idempotencyKey === undefined ? {} : { "idempotency-key": options.idempotencyKey })
  });
}

/** Resolve a run's waiting interrupts together, so sibling deadlines cannot fire between answers. */
export function resolveInterrupts(
  api: StudioClient, request: StudioInterruptsResolveRequest, options: StudioResolveOptions = {}
): Promise<StudioInterruptsResolved> {
  return api.send("POST", "/studio/v1/interrupts/resolve", request, {
    ...(options.background === true ? { prefer: "respond-async" } : {}),
    ...(options.idempotencyKey === undefined ? {} : { "idempotency-key": options.idempotencyKey })
  });
}

/** `interrupt.created`, `interrupt.resolved` and `interrupt.withdrawn` as they happen; the stream stays open. */
export function streamInterrupts(api: StudioClient, handlers: StudioStreamHandlers): StudioEventStream {
  return api.openStream("/studio/v1/interrupts/stream", handlers, true);
}

/** Read local decision receipts matching the requested run, thread or interrupt. */
export function listReceipts(api: StudioClient, filter: StudioReceiptQuery = {}): Promise<StudioReceiptList> {
  return api.send("GET", `/studio/v1/receipts${query({ ...filter })}`);
}

/** Check local receipt-chain consistency; this does not authenticate the machine that wrote it. */
export function verifyReceipts(api: StudioClient): Promise<StudioReceiptVerification> {
  return api.send("POST", "/studio/v1/receipts/verify", {});
}

/** Read the breakpoints currently configured for a run and whether its attempt is live. */
export function getRunBreakpoints(api: StudioClient, runId: string): Promise<StudioRunBreakpoints> {
  return api.send("GET", `/studio/v1/runs/${enc(runId)}/breakpoints`);
}

/** Replace a run's before/after breakpoints for its next step or continuation. */
export function setRunBreakpoints(api: StudioClient, runId: string, breakpoints: StudioBreakpoints): Promise<StudioRunBreakpoints> {
  return api.send("PUT", `/studio/v1/runs/${enc(runId)}/breakpoints`, breakpoints);
}
