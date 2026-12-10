// Recorded OpenAI replies for the toolkit page's minimal example: a file_write call, a file_read
// call, then the answer.
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange } from "@omega/core/testing";

export const WRITE_THEN_READ = [
  replyExchange(MODELS.openai, {
    id: "01",
    toolCalls: [{ id: "call_1", name: "file_write", arguments: { path: "TODO.md", content: "- ship the docs\n" } }]
  }),
  replyExchange(
    MODELS.openai,
    { id: "02", toolCalls: [{ id: "call_2", name: "file_read", arguments: { path: "TODO.md" } }] },
    { toolResultIncludes: ['"bytes":16'] }
  ),
  replyExchange(
    MODELS.openai,
    { id: "03", text: "TODO.md now reads: - ship the docs." },
    { toolResultIncludes: ["- ship the docs"] }
  )
];
