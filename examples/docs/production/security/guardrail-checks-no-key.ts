// Run guardrail-checks.ts with no API key: a request with a credential in it (no model call), then a
// request whose recorded answer carries an email address.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./guardrail-checks.ts";

// Built at run time so no file holds a token-shaped string.
export const FAKE_KEY = "sk-" + "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6";
export const WITH_KEY = `My key is ${FAKE_KEY}. Why does login fail?`;
export const REFUND = "How do I get a refund?";

export const answered = (): readonly ReplayExchange[] => [
  replyExchange(MODELS.openai, { id: "01", text: "Write to billing@example.com and we refund within 5 days." })
];

export async function main() {
  const blocked = await withReplay({ exchanges: [] }, () => example(WITH_KEY));
  const redacted = await withReplay({ exchanges: answered() }, () => example(REFUND));
  return { blocked, redacted };
}

if (process.argv[1] === import.meta.filename) await main();
