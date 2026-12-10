// The recorded vendor responses the "Scale workers elastically" example runs against (wire replay).
// Round 1 forks four workers, two at a time; the vendor refuses the fourth with 429, the way a
// rate-limited account does. Round 2 forks one worker for the missing section.
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, vendorEndpoint } from "@omega/core/testing";
import { CHANGES } from "./elastic-workers.ts";

/** The section a worker writes for `pkg`. */
export const section = (pkg: string) => `## ${pkg}\n- ${CHANGES[pkg]!.join("\n- ")}`;

/** One successful worker turn; the request must carry that package's unit of work. */
export function wrote(n: number, pkg: string): ReplayExchange {
  return replyExchange(MODELS.openai, { id: `s${n}`, text: section(pkg) }, {
    userIncludes: [`Package ${pkg}:`],
    tools: []
  });
}

export const RATE_LIMIT_MESSAGE = "Rate limit reached for gpt-4o-mini. Please try again in 20s.";

/** The vendor refuses the call with 429. */
export function rateLimited(pkg: string): ReplayExchange {
  return {
    request: {
      method: "POST",
      url: vendorEndpoint(MODELS.openai).url,
      expect: { userIncludes: [`Package ${pkg}:`] }
    },
    response: {
      status: 429,
      json: { error: { message: RATE_LIMIT_MESSAGE, type: "requests", code: "rate_limit_exceeded" } }
    }
  };
}

export const elasticExchanges: readonly ReplayExchange[] = [
  wrote(1, "api"),
  wrote(2, "billing"),
  wrote(3, "search"),
  rateLimited("web"),
  wrote(5, "web")
];
