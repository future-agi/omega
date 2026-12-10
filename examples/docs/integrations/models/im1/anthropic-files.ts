import { AnthropicMessagesProvider, createAnthropicFiles, runAgent } from "@omega/core";
import { readFile } from "node:fs/promises";

export async function main(path: string, fetchImpl?: typeof fetch) {
  const claude = new AnthropicMessagesProvider({
    id: "claude-files",
    model: "claude-sonnet-4-6",
    authMode: "apiKey",
    token: () => process.env.ANTHROPIC_API_KEY ?? "",
    ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {})
  });
  const file = await createAnthropicFiles(claude).upload({ data: await readFile(path), filename: "report.pdf", mimeType: "application/pdf" }); // (1)
  return runAgent(
    { name: "Reader", instructions: "Answer from the document.", model: claude.id },
    [
      { type: "text", text: "Summarize the report." },
      { type: "file", mimeType: "application/pdf", filename: "Report", providerFileId: file.id } // (2)
    ],
    { providers: [claude] }
  );
}
