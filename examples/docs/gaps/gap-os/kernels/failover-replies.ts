// The recorded vendor traffic of the failover example, in the order the run makes it: OpenAI answers
// the first call with 503, Anthropic answers the next two, and OpenAI answers the probe after the
// cool-down. Every reply is in the vendor's own wire format, so the real provider code parses it.
import { type ReplayFixture, replyExchange, vendorEndpoint } from "@omega/core/testing";

export const PRIMARY = "openai:gpt-4o-mini";
export const BACKUP = "anthropic:claude-sonnet-4-6";

export const OUTAGE: ReplayFixture = {
  description: "OpenAI is down once, Anthropic serves while the breaker cools, then OpenAI recovers.",
  exchanges: [
    {
      request: { method: "POST", url: vendorEndpoint(PRIMARY).url, expect: { userIncludes: ["billing"] } },
      response: {
        status: 503,
        json: { error: { message: "The server is overloaded. Please try again later.", type: "server_error" } }
      }
    },
    replyExchange(BACKUP, { id: "02", text: "Yes, billing is up." }, { userIncludes: ["billing"] }),
    replyExchange(BACKUP, { id: "03", text: "Yes, search is up." }, { userIncludes: ["search"] }),
    replyExchange(PRIMARY, { id: "04", text: "Yes, login is up." }, { userIncludes: ["login"] })
  ]
};
