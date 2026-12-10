import { mkdir } from "node:fs/promises";
import path from "node:path";
import { alertSendFailure, alertSendFailureText, postAlertHttpJson } from "./alert-http-post.js";
import type {
  ModelRoutePolicyDriftAlertDelivery,
  ModelRoutePolicyDriftAlertSinkKind
} from "./model-route-drift-worker.js";
import type { JsonObject } from "./types.js";

/** A route-drift alert POSTed to a `webhook` or `ticket` sink's http(s) target. */
export interface ModelRoutePolicyDriftAlertHttpRequest {
  readonly url: string;
  readonly method: "POST";
  readonly headers: JsonObject;
  /** The delivery itself, as JSON. */
  readonly body: JsonObject;
  readonly dedupeKey: string;
  readonly sinkKind: ModelRoutePolicyDriftAlertSinkKind;
}

export interface ModelRoutePolicyDriftAlertHttpResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly body?: string | undefined;
}

/** What a sender reports for one delivery. `ok: false` records the delivery as `failed`. */
export interface ModelRoutePolicyDriftAlertSendResult {
  readonly ok: boolean;
  readonly error?: string | undefined;
}

export type ModelRoutePolicyDriftAlertSender = (
  delivery: ModelRoutePolicyDriftAlertDelivery
) => Promise<ModelRoutePolicyDriftAlertSendResult> | ModelRoutePolicyDriftAlertSendResult;

/** How `dispatchModelRoutePolicyDriftAlertDeliveryPlan` sends the deliveries it executes. */
export interface ModelRoutePolicyDriftAlertSendOptions {
  /**
   * Posts a `webhook` or `ticket` delivery whose target is an http(s) URL. Default: `fetch`, aborted after
   * `timeoutMs`. A response that is not ok records the delivery as `failed`.
   */
  readonly httpPost?: ((request: ModelRoutePolicyDriftAlertHttpRequest) => Promise<ModelRoutePolicyDriftAlertHttpResponse>) | undefined;
  /** Milliseconds before the default `httpPost` gives up. Default 10,000. */
  readonly timeoutMs?: number | undefined;
  /** Receives each `console` delivery. Default: one JSON line through `console.log`. */
  readonly consoleWriter?: ((delivery: ModelRoutePolicyDriftAlertDelivery) => Promise<void> | void) | undefined;
  /** A sender per sink kind. It replaces the built-in sender for that kind, and is the only way to send `custom`. */
  readonly senders?: Partial<Record<ModelRoutePolicyDriftAlertSinkKind, ModelRoutePolicyDriftAlertSender>> | undefined;
}

/** The outcome of sending one delivery: `skipped` when the sink has nowhere to send it. */
export interface ModelRoutePolicyDriftAlertDeliveryOutcome {
  readonly status: "sent" | "failed" | "skipped";
  readonly error?: string | undefined;
}

/**
 * Send one route-drift delivery. `file` appends a JSON line to the target; `console` calls `consoleWriter`;
 * `webhook` and `ticket` POST to an http(s) target, or else append to `metadata.outboxPath`; `custom` needs a
 * sender in `senders`. A delivery with nowhere to go is `skipped` with the reason, never `sent`.
 */
export async function sendModelRoutePolicyDriftAlertDelivery(
  delivery: ModelRoutePolicyDriftAlertDelivery,
  options: ModelRoutePolicyDriftAlertSendOptions = {}
): Promise<ModelRoutePolicyDriftAlertDeliveryOutcome> {
  const sender = options.senders?.[delivery.sinkKind];
  if (sender !== undefined) {
    const result = await sender(delivery);
    return result.ok ? { status: "sent" } : { status: "failed", error: result.error ?? `${delivery.sinkKind} sender reported failure.` };
  }
  switch (delivery.sinkKind) {
    case "file":
      if (delivery.target === undefined || delivery.target.trim() === "") {
        return { status: "failed", error: "File sink target is required." };
      }
      await appendJsonLine(delivery.target, delivery);
      return { status: "sent" };
    case "console":
      await (options.consoleWriter ?? ((entry) => console.log(JSON.stringify(entry))))(delivery);
      return { status: "sent" };
    case "webhook":
    case "ticket":
      return sendHttpOrOutbox(delivery, options);
    case "custom":
      return { status: "skipped", error: "custom sink requires a sender in senders.custom." };
  }
}

async function sendHttpOrOutbox(
  delivery: ModelRoutePolicyDriftAlertDelivery,
  options: ModelRoutePolicyDriftAlertSendOptions
): Promise<ModelRoutePolicyDriftAlertDeliveryOutcome> {
  const target = delivery.target;
  if (target !== undefined && /^https?:\/\//.test(target)) {
    const request: ModelRoutePolicyDriftAlertHttpRequest = {
      url: target,
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-omega-alert-dedupe-key": delivery.dedupeKey,
        "x-omega-alert-severity": delivery.severity
      },
      body: delivery as unknown as JsonObject,
      dedupeKey: delivery.dedupeKey,
      sinkKind: delivery.sinkKind
    };
    try {
      const response = options.httpPost !== undefined
        ? await options.httpPost(request)
        : await postAlertHttpJson(request, options.timeoutMs);
      return response.ok ? { status: "sent" } : { status: "failed", error: alertSendFailureText(alertSendFailure(undefined, response)) };
    } catch (error) {
      return { status: "failed", error: alertSendFailureText(alertSendFailure(error)) };
    }
  }
  const outboxPath = delivery.metadata?.["outboxPath"];
  if (typeof outboxPath === "string" && outboxPath.trim() !== "") {
    await appendJsonLine(outboxPath, delivery);
    return { status: "sent" };
  }
  return {
    status: "skipped",
    error: `${delivery.sinkKind} sink requires an http(s) target, metadata.outboxPath, or a sender in senders.${delivery.sinkKind}.`
  };
}

async function appendJsonLine(filePath: string, delivery: ModelRoutePolicyDriftAlertDelivery): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await appendJsonl(filePath, delivery, { mode: 0o600 });
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { appendJsonl } from "./harness-os/runtime/jsonl-append-async.js";
