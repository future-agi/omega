// Before (LangChain.js v1): retry and fallback middleware, for "Middleware" on
// docs/public-docs/get-started/migrate/from-langchain.md. Written for that page, not copied.
// Not run by Omega's CI and not type-checked: examples/docs/tsconfig.json excludes before/.
// API checked on 2026-09-26 against
// https://docs.langchain.com/oss/javascript/langchain/middleware/built-in and, for the order of
// wrap hooks (the first middleware is the outermost), .../langchain/middleware/custom

import { createAgent, modelFallbackMiddleware, modelRetryMiddleware } from "langchain";

const isRateLimited = (error: Error) => /\b429\b/.test(error.message);

export async function main() {
  const agent = createAgent({
    model: "openai:gpt-4o-mini",
    systemPrompt: "Answer in one sentence.",
    tools: [],
    middleware: [
      modelFallbackMiddleware("anthropic:claude-sonnet-4-6"),
      modelRetryMiddleware({ maxRetries: 2, retryOn: isRateLimited, onFailure: "error" })
    ]
  });
  const result = await agent.invoke({
    messages: [{ role: "user", content: "What is the capital of Portugal?" }]
  });
  console.log(result.messages.at(-1)?.content);
  return result;
}
