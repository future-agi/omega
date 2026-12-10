// The recorded model turns the workflow how-tos run against (wire replay, no key, no network).
// Tests and check scripts import them, so a page's output block and its test agree on every reply.
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange } from "@omega/core/testing";

// --- Wait for a reply -------------------------------------------------------------------------

export const TICKET = { id: "T-3001", text: "My order has not arrived and tracking shows nothing." };
export const QUESTION = "Could you send me your order number so I can trace the parcel?";
export const CUSTOMER_REPLY = "It is order 7731.";
export const RESOLUTION =
  "Thanks, I have opened a trace with the carrier for order 7731. " +
  "You will hear from us within one business day.";

/** Process 1 calls the asker once; process 2 calls the resolver once. */
export const askExchange = replyExchange(MODELS.openai, { id: "w1", text: QUESTION }, {
  system: "Write one short question that asks the customer for the detail you need.",
  tools: [],
  userIncludes: [TICKET.text]
});
export const resolveExchange = replyExchange(MODELS.openai, { id: "w2", text: RESOLUTION }, {
  system: "Tell the customer what happens next, in two sentences.",
  tools: [],
  userIncludes: [
    `Ticket: ${TICKET.text}`,
    `We asked: ${QUESTION}`,
    `The customer replied: ${CUSTOMER_REPLY}`
  ]
});

// --- Run background jobs ----------------------------------------------------------------------

export const JOB_TICKETS = [
  "Ticket 101: order 88 shows two charges.",
  "Ticket 102: order 91 never arrived."
];

/** One queued ticket, run by the worker: look the order up, then answer. */
function triageExchanges(orderId: string, answer: string, n: number) {
  return [
    replyExchange(MODELS.openai, {
      id: `j${n}a`,
      toolCalls: [{ id: `call_${orderId}`, name: "lookup_order", arguments: { orderId } }]
    }, { tools: ["lookup_order"], userIncludes: [`order ${orderId}`] }),
    replyExchange(MODELS.openai, { id: `j${n}b`, text: answer }, {
      toolResultIncludes: [`"orderId":"${orderId}"`]
    })
  ];
}

export const JOB_ANSWERS = [
  "Billing, high: order 88 was charged twice; refund one charge.",
  "Delivery, normal: order 91 is with the courier; share the tracking link."
];

export const jobExchanges = [
  ...triageExchanges("88", JOB_ANSWERS[0]!, 1),
  ...triageExchanges("91", JOB_ANSWERS[1]!, 2)
];

// --- Schedule a nightly agent -----------------------------------------------------------------

export const DIGESTS = [
  "- db-2 disk at 91%\n- no other alerts\n- no action needed tonight",
  "- db-2 disk at 91%\n- still rising\n- ticket OPS-12 opened"
];

/** One night's run: read the alerts since the last run, then write the digest. */
export function nightExchanges(since: string, text: string, n: number) {
  return [
    replyExchange(MODELS.openai, {
      id: `n${n}a`,
      toolCalls: [{ id: `call_alerts_${n}`, name: "read_alerts", arguments: { since } }]
    }, {
      system: "Read the alerts with read_alerts, then summarize them in three bullet points.",
      tools: ["read_alerts"],
      userIncludes: [`Write the digest of the alerts since ${since}.`]
    }),
    replyExchange(MODELS.openai, { id: `n${n}b`, text }, { toolResultIncludes: [`"since":"${since}"`] })
  ];
}

/** The two nights the page's check runs: 25 and 26 September. */
export const nightlyExchanges = [
  ...nightExchanges("2026-09-24T02:00:00.000Z", DIGESTS[0]!, 1),
  ...nightExchanges("2026-09-25T02:00:00.000Z", DIGESTS[1]!, 2)
];
