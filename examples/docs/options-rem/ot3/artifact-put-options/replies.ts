// Recorded OpenAI replies for put.ts: a file_write call that writes report.md, then the answer.
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange } from "@omega/core/testing";

export const REPORT = "# Week 39\n\n- 12 tickets closed\n";

export const WRITE_REPORT = [
  replyExchange(MODELS.openai, {
    id: "01",
    toolCalls: [{ id: "call_1", name: "file_write", arguments: { path: "report.md", content: REPORT } }]
  }),
  replyExchange(MODELS.openai, { id: "02", text: "report.md is written." }, { toolResultIncludes: ["report.md"] })
];
