// Sample `support` (Studio's first sample, STUDIO-10X §6.2.1): a workflow with two agent steps on the house model.
//
//   input -> lookup (tool step: lookup_order, read-only)
//         -> draft  (agent "Draft reply": decides the route; answers only {"route", "reason"})
//         -> reply  (agent "Write the reply": does what the route says, then answers the customer)
//         -> final  (the reply's text)
//
// Draft reply never speaks to the customer and never acts, so no reply can claim a refund before it happened: Write
// the reply acts first (write_file for a note to the refunds team, issue_refund for a refund; both destructive, so
// Studio asks you before either runs) and writes to the customer only after the tool result came back. The shop, its
// orders and the refund are sample data (support-tools.ts). The model is vertex:gemini-3.5-flash (house-model.ts);
// with no Google credentials a turn fails with one sentence saying what to set, never with a stand-in answer.
//
// A conversation chats: Studio sends each later turn with `messages`, the conversation's earlier messages (each turn's
// message and its reply, oldest first), so "Can you refund it instead?" after "My order A-1001 never arrived" is about
// A-1001. The lookup reads them for the order id, and both agents see them.

import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, toolStep, type ToolApprovalHandler } from "@omega/core";
import { HOUSE_MODEL, houseModel } from "./house-model.ts";
import { issueRefund, lookupOrder, writeFile } from "./support-tools.ts";

export const DRAFT_INSTRUCTIONS = [
  "You decide how Acme's support desk handles one customer message. You are given the message, the conversation's earlier messages (none on a first message) and the order lookup.",
  "The customer may refer to an order from earlier in the conversation (\"it\", \"that order\"); the lookup has already found that order.",
  'Answer with only a JSON object and nothing else (no code fence): {"route": "...", "reason": "..."}.',
  "route is one of:",
  '- "refund": the customer asks for their money back, and the lookup says the order is refundable.',
  '- "note": the order is lost or damaged and the customer has not asked for their money back. The refunds team then gets a note so they can offer a refund or a replacement.',
  '- "answer": anything else, such as a question about where an order is, a question about something the earlier messages say was already done (a refund already issued, a note already sent), an order that is not refundable, or no order found.',
  "reason is one sentence that names the order id and the fact from the lookup that decided the route."
].join("\n");

export const REPLY_INSTRUCTIONS = [
  "You write Acme support's reply to a customer. You are given their message, the conversation's earlier messages (none on a first message), the order lookup and the route that was decided.",
  "First do what the route says:",
  '- route "note": call write_file once, with path "refund-note.txt" and a note of two or three lines for the refunds team: the order id, the item, what happened (from the lookup) and what the customer said.',
  '- route "refund": call issue_refund once, with the order id, the order\'s full amount and a short reason.',
  '- route "answer": call no tool.',
  "Then write the reply: two to four plain sentences to the customer that name the order id.",
  "Say only what actually happened. If a tool was refused or failed, say plainly that it was not done yet and that a teammate will follow up; never invent a reason, a system or a team.",
  "The earlier messages are what already happened in this conversation: a refund or a note that an earlier reply says was done, was done. When the customer asks about it (how much, for which order), answer from those messages, with the same amount and order id.",
  "Never say a refund was issued unless issue_refund came back with refunded, in this turn or in an earlier reply of this conversation. Never mention routes, tools, files or JSON."
].join("\n");

/** The conversation's earlier messages in an agent's input: JSON, oldest first; empty on a first message. */
const EARLIER = "Earlier messages in this conversation (oldest first; empty on a first message):\n{{input.messages}}";

export const draftReply = agent({
  id: "draft-reply",
  name: "Draft reply",
  description: "Decides the route and the reason; never speaks to the customer.",
  model: HOUSE_MODEL,
  instructions: DRAFT_INSTRUCTIONS,
  memory: false,
  tools: []
});

export const writeReply = agent({
  id: "write-reply",
  name: "Write the reply",
  description: "Acts on the route (asks first), then answers the customer.",
  model: HOUSE_MODEL,
  instructions: REPLY_INSTRUCTIONS,
  memory: false,
  tools: [writeFile, issueRefund]
});

export const workflow = defineWorkflow({
  id: "support",
  name: "Support",
  description: "Answers order questions; asks before it writes a file or issues a refund.",
  steps: [
    inputStep("input"),
    toolStep("lookup", lookupOrder, { label: "Look up order", arguments: { message: "{{input.message}}", earlier: "{{input.messages}}" } }),
    agentStep("draft", draftReply, {
      label: "Draft reply",
      input: `Customer message:\n{{input.message}}\n\n${EARLIER}\n\nOrder lookup:\n{{nodes.lookup.content}}`
    }),
    agentStep("reply", writeReply, {
      label: "Write the reply",
      input: `Customer message:\n{{input.message}}\n\n${EARLIER}\n\nOrder lookup:\n{{nodes.lookup.content}}\n\nDecided:\n{{nodes.draft.content}}`
    }),
    outputStep("final", { label: "Answer", inputFrom: "nodes.reply.content" })
  ]
});

/** Studio calls this with its runtime hooks, so write_file and issue_refund ask the person using Studio first. */
export function app(studio?: { readonly approveTool?: ToolApprovalHandler }) {
  return createOmega({
    providers: [houseModel()],
    trace: new InMemoryTraceSink(),
    ...(studio?.approveTool === undefined ? {} : { approveTool: studio.approveTool })
  });
}
