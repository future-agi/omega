// The client side of approvals: one concern. Browser-safe (fetch only, type-only imports). Every call goes through a
// StudioClient, so it carries the page's token, and a refusal arrives as a StudioClientError whose `details.refusal`
// names the approval refusal code (APPROVAL_NOT_ALLOWED, APPROVAL_ALREADY_DECIDED, ...).

import type { ApprovalDecided, ApprovalDecideRequest, ApprovalKind, ApprovalList, ApprovalRecordV1, ApprovalStatus } from "../approvals.js";
import type { StudioEventStream } from "./sse.js";
import type { StudioClient, StudioStreamHandlers } from "./client.js";
import type { StudioResolveOptions } from "./controls.js";

/** Filters for `GET /studio/v1/approvals`; an omitted status lists pending approvals. */
export interface StudioApprovalQuery {
  /** `pending` (default), `resolved`, `withdrawn`, `expired` or `all`. */
  readonly status?: ApprovalStatus | "all";
  readonly runId?: string;
  readonly threadId?: string;
  readonly kind?: ApprovalKind;
  /** 1 to 200 (default 50). */
  readonly limit?: number;
  /** The `next` of the previous page. */
  readonly cursor?: string;
}

const QUERY_FIELDS = ["status", "runId", "threadId", "kind", "limit", "cursor"] as const;

function approvalQuery(filter: StudioApprovalQuery): string {
  const params = new URLSearchParams();
  for (const name of QUERY_FIELDS) {
    const value: unknown = Object.hasOwn(filter, name) ? filter[name] : undefined;
    if (value !== undefined) params.set(name, String(value));
  }
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
}

const enc = encodeURIComponent;

/** List approvals matching the filters, oldest first, one page at a time. */
export function listApprovals(api: StudioClient, filter: StudioApprovalQuery = {}): Promise<ApprovalList> {
  return api.send("GET", `/studio/v1/approvals${approvalQuery(filter)}`);
}

/** Read one approval record. */
export function getApproval(api: StudioClient, approvalId: string): Promise<ApprovalRecordV1> {
  return api.send("GET", `/studio/v1/approvals/${enc(approvalId)}`);
}

/** Decide an approval; the same decision again answers the record with `duplicate: true`. */
export function decideApproval(
  api: StudioClient, approvalId: string, request: ApprovalDecideRequest, options: StudioResolveOptions = {}
): Promise<ApprovalDecided> {
  return api.send("POST", `/studio/v1/approvals/${enc(approvalId)}/decide`, request, {
    ...(options.background === true ? { prefer: "respond-async" } : {}),
    ...(options.idempotencyKey === undefined ? {} : { "idempotency-key": options.idempotencyKey })
  });
}

/** `approval.requested`, `approval.resolved` and `approval.withdrawn` as they happen; the stream stays open. */
export function streamApprovals(api: StudioClient, handlers: StudioStreamHandlers): StudioEventStream {
  return api.openStream("/studio/v1/approvals/stream", handlers, true);
}
