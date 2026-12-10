// Test plumbing: a minimal ModelRequest, for tests that call a provider's generate() directly to
// show what one option does to the request body.
import type { ContentPart, Message, ModelRequest, ModelToolSchema } from "@omega/core";

export const TEST_AGENT = { id: "helper", name: "Helper", instructions: "Answer briefly.", model: "test" };

export function modelRequest(
  user: string | ContentPart[] = "What is the capital of Portugal?",
  extra: Partial<ModelRequest> & { history?: Message[]; tools?: ModelToolSchema[] } = {}
): ModelRequest {
  const { history = [], ...rest } = extra;
  return {
    agent: TEST_AGENT,
    messages: [{ role: "system", content: TEST_AGENT.instructions }, ...history, { role: "user", content: user }],
    tools: [],
    modalities: ["text"],
    ...rest
  };
}
