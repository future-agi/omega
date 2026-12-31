// The review of a society run's changes over Studio: the list of runs that wait, and the decision on some of their
// results. The review itself is core's (`omega-society-review/v1`); these are its request and answer on the wire.

import type { SocietyReview, SocietyReviewOutcome } from "@omega/core";

/** `GET /studio/v1/society/reviews`: the runs of this project whose changes wait for a decision, newest first. */
export interface StudioSocietyReviewList {
  readonly reviews: readonly SocietyReview[];
}

/** Body of `POST /studio/v1/society/reviews/{reviewId}/decide`. At least one field says something. */
export interface StudioSocietyReviewDecision {
  readonly accept?: readonly string[];
  readonly reject?: readonly string[];
  /** Accept every verified result that is still undecided; never a failed or unverified one. */
  readonly acceptVerified?: boolean;
}

/** What a decision did. */
export type StudioSocietyReviewOutcome = SocietyReviewOutcome;

/** The most results one decision names. */
export const STUDIO_SOCIETY_REVIEW_MAX_IDS = 5_000;

/** Strictly validates a decision's body. @throws TypeError - What is wrong with it. */
export function parseStudioSocietyReviewDecision(value: unknown): StudioSocietyReviewDecision {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new TypeError('a review decision must be a JSON object: {"accept": ["..."]}');
  const body = value as Record<string, unknown>;
  const unknown = Object.keys(body).find(
    (key) => key !== "accept" && key !== "reject" && key !== "acceptVerified",
  );
  if (unknown !== undefined)
    throw new TypeError(`a review decision has unknown field ${JSON.stringify(unknown)}`);
  const accept = idsOf(body, "accept"),
    reject = idsOf(body, "reject");
  const { acceptVerified } = body;
  if (acceptVerified !== undefined && typeof acceptVerified !== "boolean")
    throw new TypeError("acceptVerified must be true or false");
  if (accept.length + reject.length === 0 && acceptVerified !== true)
    throw new TypeError("a review decision must accept or reject something");
  return { accept, reject, acceptVerified: acceptVerified === true };
}

function idsOf(body: Record<string, unknown>, field: "accept" | "reject"): readonly string[] {
  const ids = body[field];
  if (ids === undefined) return [];
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || id === ""))
    throw new TypeError(`${field} must be a list of result ids`);
  if (ids.length > STUDIO_SOCIETY_REVIEW_MAX_IDS)
    throw new TypeError(`${field} names more than ${STUDIO_SOCIETY_REVIEW_MAX_IDS} results`);
  return ids as string[];
}
