// The review of society changes, over HTTP: which runs of this project wait, and a decision on some of their results.
// The decision is core's (`decideSocietyReview`), on the same record that `omega society review` uses, so a rejected
// result is never applied whichever of the two is asked. The write-receipt seam receipts each decision.

import { decideSocietyReview, listSocietyReviews, SocietyReviewError } from "@omega/core";
import {
  parseStudioSocietyReviewDecision,
  StudioProtocolError,
  type StudioSocietyReviewDecision,
  type StudioSocietyReviewList,
} from "@omega/studio-protocol";
import { decodePathSegment, parseJsonBody, readBody } from "../http/body.js";
import { studioReceiptActor } from "../receipts/receipt-actor.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { checkSocietyApprover } from "./control.js";

async function decide(context: StudioRouteContext): Promise<void> {
  const reviewId = decodePathSegment(context.params.reviewId ?? "", "review id");
  checkSocietyApprover(context, studioReceiptActor(context), "decideSocietyReview");
  let decision: StudioSocietyReviewDecision;
  try {
    decision = parseStudioSocietyReviewDecision(
      parseJsonBody(await readBody(context.req, context.state.maxBodyBytes)),
    );
  } catch (error) {
    if (error instanceof TypeError)
      throw new StudioProtocolError("invalid_request", error.message, 400);
    throw error;
  }
  try {
    const location = { workspaceRoot: context.state.project.root };
    context.reply.json(200, await decideSocietyReview(location, reviewId, decision));
  } catch (error) {
    if (!(error instanceof SocietyReviewError)) throw error;
    if (error.code === "not_found") throw new StudioProtocolError("not_found", error.message, 404);
    throw new StudioProtocolError(
      "invalid_request",
      error.message,
      error.code === "invalid_request" ? 400 : 409,
      { reason: error.code },
    );
  }
}

export const societyReviewRoutes: readonly StudioRoute[] = [
  {
    method: "GET",
    path: "/studio/v1/society/reviews",
    group: "api",
    operationId: "listSocietyReviews",
    handle: async (context) => {
      const answer: StudioSocietyReviewList = {
        reviews: await listSocietyReviews({ workspaceRoot: context.state.project.root }),
      };
      context.reply.json(200, answer);
    },
  },
  {
    method: "POST",
    path: "/studio/v1/society/reviews/{reviewId}/decide",
    group: "api",
    operationId: "decideSocietyReview",
    handle: decide,
  },
];
