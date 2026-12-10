// The recorded model turns the "Verify a task tree" example runs against (wire replay): the
// estimator is asked for the order total twice and is wrong both times. The second request must
// carry the first certificate's evidence, which is how the tree tells the model what failed.
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, vendorEndpoint } from "@omega/core/testing";
import { GOAL } from "./verified-tree.ts";

export const ESTIMATOR_SYSTEM = "Answer with the order total in USD only, for example $12.34.";

export const wrongTwice: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "e1", text: "The total is $96.50." }, {
    system: ESTIMATOR_SYSTEM,
    userIncludes: [GOAL]
  }),
  replyExchange(MODELS.openai, { id: "e2", text: "Sorry, the total is $104.00." }, {
    system: ESTIMATOR_SYSTEM,
    userIncludes: ["Your last answer was rejected: recomputed 106.50; got 96.5"]
  })
];

/** A model that gets the total right the first time: the root verifies and nothing is split. */
export const rightFirstTime: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "e3", text: "$106.50" }, { userIncludes: [GOAL] })
];

/** The vendor refuses the estimator's first call with 429, the way a rate-limited account does. */
export const rateLimited: readonly ReplayExchange[] = [
  {
    request: { method: "POST", url: vendorEndpoint(MODELS.openai).url, expect: { userIncludes: [GOAL] } },
    response: {
      status: 429,
      json: { error: { message: "Rate limit reached for gpt-4o-mini.", code: "rate_limit_exceeded" } }
    }
  }
];
