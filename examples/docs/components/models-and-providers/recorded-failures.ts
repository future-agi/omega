// Test plumbing shared by this directory's tests: an OpenAI Responses API error reply with a given
// HTTP status, in the shape the vendor sends it.
import type { ReplayExchange } from "@omega/core/testing";

export function failure(status: number, url = "https://api.openai.com/v1/responses"): ReplayExchange {
  const message = status === 429 ? "Rate limit reached" : status === 401 ? "Incorrect API key" : "Server error";
  return { request: { url }, response: { status, json: { error: { message } } } };
}
