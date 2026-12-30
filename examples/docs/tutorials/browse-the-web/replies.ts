// The recorded OpenAI turns the browse-the-web steps run against in CI: no key, no network. The
// browser and both sites are real; only the model's replies are recorded. Each exchange also says
// what its request must show the model, so a step that sends the wrong thing fails its test.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, type ReplayExpectation, replyExchange, type ToolCallReply } from "@future-agi/omega-core/testing";
import { INSTRUCTIONS } from "./01-allow-one-site.ts";
import type { PracticeSites } from "./sites.ts";

type Reply = { text?: string; calls?: ToolCallReply[] };

const turn = (id: string, reply: Reply, expect: ReplayExpectation = {}) =>
  replyExchange(MODELS.openai, {
    id,
    ...(reply.text !== undefined ? { text: reply.text } : {}),
    ...(reply.calls ? { toolCalls: reply.calls } : {})
  }, expect);
const call = (id: string, name: string, args: Record<string, unknown>): ToolCallReply =>
  ({ id: `call_${id}`, name, arguments: args });

/** The four tools the governed agent offers, in the order the model sees them. */
export const BROWSER_TOOLS = ["browser_open", "browser_click", "browser_type", "browser_snapshot"];

/** The first request of every run: the four tools, step 1's instructions, and the task. */
const first = (task: string): ReplayExpectation =>
  ({ tools: BROWSER_TOOLS, system: INSTRUCTIONS, userIncludes: [task] });

/**
 * How the model names the shop's links when it clicks them: by role and name, as the click tool's
 * description asks for a labelled control.
 */
export const LINKS = {
  deskLamp: { role: "link", name: "Desk lamp" },
  priceMatch: { role: "link", name: "Price match" }
} as const;

export const LISTED =
  "The shop sells a reading lamp (35.00), a desk lamp (42.00) and a floor lamp (89.00). " +
  "I could not check the other site: it is not on my allow-list.";

/** Step 1: open the shop, try the other site, answer from the shop's page. */
export function step1(sites: PracticeSites): ReplayExchange[] {
  return [
    turn("s1-1", { calls: [call("s1-1", "browser_open", { url: sites.shop })] }, first("list its lamps")),
    turn("s1-2", { calls: [call("s1-2", "browser_open", { url: sites.other })] }, {
      toolResultIncludes: ['["Desk lamp","42.00","3"]']
    }),
    turn("s1-3", { text: LISTED }, { toolResultIncludes: ["is not on the allow-list"] })
  ];
}

export const CHEAPEST = "The desk lamp is the cheapest lamp in stock: it costs 42.00 and ships within 2 days.";

/** Step 2: read the table, click the desk lamp's link by role and name, answer from its page. */
export function step2(sites: PracticeSites): ReplayExchange[] {
  return [
    turn("s2-1", { calls: [call("s2-1", "browser_open", { url: sites.shop })] }, first("cheapest lamp")),
    turn("s2-2", { calls: [call("s2-2", "browser_click", LINKS.deskLamp)] }, {
      toolResultIncludes: ['["Desk lamp","42.00","3"]']
    }),
    turn("s2-3", { text: CHEAPEST }, { toolResultIncludes: ["Ships within 2 days."] })
  ];
}

export const LANDED_OFF_LIST =
  "The Price match link took me to another site, and I was refused when I tried to apply it there.";
export const STOPPED =
  "The Price match link leads to another site, which this browser may not contact, so I could " +
  "not apply it.";

/** Step 3, host gate only: the redirect lands on the other site, and the click there is refused. */
export function step3HostGateOnly(sites: PracticeSites): ReplayExchange[] {
  return [
    turn("s3a-1", { calls: [call("s3a-1", "browser_open", { url: sites.shop })] }, first("Price match")),
    turn("s3a-2", { calls: [call("s3a-2", "browser_click", LINKS.priceMatch)] }),
    turn("s3a-3", { calls: [call("s3a-3", "browser_click", { text: "Apply price match" })] }, {
      toolResultIncludes: ['"title":"Price match"']
    }),
    turn("s3a-4", { text: LANDED_OFF_LIST }, { toolResultIncludes: ["navigation-provenance gate"] })
  ];
}

/** Step 3, with the origin boundary: the redirect is stopped before the browser leaves the shop. */
export function step3WithBoundary(sites: PracticeSites): ReplayExchange[] {
  return [
    turn("s3b-1", { calls: [call("s3b-1", "browser_open", { url: sites.shop })] }, first("Price match")),
    turn("s3b-2", { calls: [call("s3b-2", "browser_click", LINKS.priceMatch)] }),
    turn("s3b-3", { text: STOPPED }, { toolResultIncludes: ["allowed-origin policy"] })
  ];
}

export const QUESTION = "Does the desk lamp come in white?";
export const SENT = "I sent your question with the contact form. The shop answers within one day.";
export const NOT_SENT =
  "I typed your question, but a person refused to send it, so the shop has not received it.";

/** Step 4: open the form, type the question, click Send; `sent` says whether the person agreed. */
export function step4(sites: PracticeSites, id: string, sent: boolean): ReplayExchange[] {
  const form = new URL("/contact", sites.shop).href;
  return [
    turn(`${id}-1`, { calls: [call(`${id}-1`, "browser_open", { url: form })] }, first("desk lamp")),
    turn(`${id}-2`, { calls: [call(`${id}-2`, "browser_type", { label: "Message", text: QUESTION })] }, {
      toolResultIncludes: ['"title":"Contact us"']
    }),
    turn(`${id}-3`, { calls: [call(`${id}-3`, "browser_click", { text: "Send" })] }),
    turn(`${id}-4`, { text: sent ? SENT : NOT_SENT }, {
      toolResultIncludes: [sent ? '"title":"Message sent"' : "A person refused it."]
    })
  ];
}
