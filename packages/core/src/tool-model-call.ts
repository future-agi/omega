import { spendBudgetLedgerForProvider } from "./spend-budget.js";
import { generateViaStream } from "./streaming.js";
import type { ContentPart, JsonObject, ModelProvider, ModelRequest } from "./types.js";

/**
 * One text-only call to a helper model with no tools, used by the model-backed defaults of the tool
 * selector and the tool emulator. It returns the answer's text; failures and aborts reject.
 */
export async function askHelperModel(
  model: ModelProvider,
  id: string,
  instructions: string,
  prompt: string,
  signal: AbortSignal | undefined,
  responseFormat?: { readonly name: string; readonly schema: JsonObject }
): Promise<string> {
  const request: ModelRequest = {
    agent: { id, name: id, instructions, model: model.id },
    messages: [{ role: "system", content: instructions }, { role: "user", content: prompt }],
    tools: [],
    modalities: ["text"],
    ...(responseFormat === undefined ? {} : { responseFormat: { type: "json_schema", ...responseFormat } }),
    ...(signal === undefined ? {} : { signal })
  };
  const response = await generateViaStream(model, request, { stream: spendBudgetLedgerForProvider(model) === undefined });
  const content = response.content;
  return typeof content === "string" ? content : content.map(partText).join("\n");
}

function partText(part: ContentPart): string {
  return part.type === "text" ? part.text : "";
}
