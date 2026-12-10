// The recorded model turns the workflow examples on the page run against (wire replay). Tests and
// output scripts import them, so a page's output block and its test agree on every reply.
import { MODELS } from "../../_shared/models.ts";
import { replyExchange } from "@omega/core/testing";

export const ORDER_REPLY =
  "Sorry for the wait: order A-1042 is delayed and should now arrive on 4 October.";

/** The smallest example's one model turn: the reply writer, offered no tools. */
export const orderReplyExchanges = [
  replyExchange(MODELS.openai, { id: "01", text: ORDER_REPLY }, {
    system: "Write a one-sentence reply to the customer.",
    tools: [],
    userIncludes: ["Order A-1042 is delayed, now due 4 October. Tell the customer."]
  })
];

export const SUMMARY = "Exports fail silently in Safari.";

/** The streaming example's one model turn. */
export const streamingExchanges = [
  replyExchange(MODELS.openai, { id: "02", text: SUMMARY }, {
    system: "Summarize the ticket in one sentence.",
    stream: true
  })
];

/** What the streaming example prints: one line per event, raw vendor chunks left out. */
export const STREAM_LOG = [
  "workflow.started",
  "workflow.superstep.started 0",
  "workflow.step.started input",
  "workflow.step.finished input",
  "workflow.checkpointed 0 after_superstep",
  "workflow.superstep.started 1",
  "workflow.step.started summary",
  "workflow.model.stream summary model.stream.started",
  "workflow.model.stream summary model.stream.delta",
  "workflow.model.stream summary model.stream.delta",
  "workflow.model.stream summary model.stream.completed",
  "workflow.step.finished summary",
  "workflow.checkpointed 1 after_superstep",
  "workflow.superstep.started 2",
  "workflow.step.started final",
  "workflow.step.finished final",
  "workflow.checkpointed 2 after_superstep",
  "workflow.checkpointed 2 finished",
  "workflow.finished"
];
