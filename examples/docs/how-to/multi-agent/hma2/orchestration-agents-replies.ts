// The recorded model turns the "Run each item with an agent" variation runs against (wire replay):
// the writer is asked for the release notes, then for the announcement. Each exchange checks the
// system prompt and the work item's objective the agent was shown.
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, vendorEndpoint } from "@omega/core/testing";

export const WRITER_SYSTEM = "Write the requested release text in Markdown.";
export const NOTES = "# 2.4.0\n\n- Orders return 409 on a duplicate idempotency key.";
export const POST = "# Omega 2.4.0 is out\n\nDuplicate orders now fail fast.";

const ask = (id: string, objective: string, text: string): ReplayExchange =>
  replyExchange(MODELS.openai, { id, text }, {
    system: WRITER_SYSTEM,
    tools: [],
    userIncludes: [objective]
  });

/** Both items answered: the notes, then the post. */
export const bothWritten: readonly ReplayExchange[] = [
  ask("w1", "Draft the 2.4.0 release notes.", NOTES),
  ask("w2", "Write the announcement post for 2.4.0.", POST)
];

/** The notes are written; the vendor refuses the announcement with 429. */
export const announceRefused: readonly ReplayExchange[] = [
  ask("w1", "Draft the 2.4.0 release notes.", NOTES),
  {
    request: {
      method: "POST",
      url: vendorEndpoint(MODELS.openai).url,
      expect: { userIncludes: ["Write the announcement post for 2.4.0."] }
    },
    response: {
      status: 429,
      json: { error: { message: "Rate limit reached for gpt-4o-mini.", code: "rate_limit_exceeded" } }
    }
  }
];
