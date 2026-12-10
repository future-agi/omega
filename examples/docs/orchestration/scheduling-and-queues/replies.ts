// The recorded model turn the scheduling examples on the page run against (wire replay).
import { MODELS } from "../../_shared/models.ts";
import { replyExchange } from "@omega/core/testing";

export const DIGEST_REPLY = "Overnight: 3 alerts, all resolved; no action needed.";

/** One turn of the nightly digest agent. */
export const digestExchanges = [
  replyExchange(MODELS.openai, { id: "21", text: DIGEST_REPLY }, {
    system: "Summarize last night's alerts in one sentence.",
    userIncludes: ["Write the digest for digest-20260925T020000Z."]
  })
];
