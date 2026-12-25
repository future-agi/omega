/**
 * OpenAI's model for a start that names none on `omega code-worker` and on the Future AGI gateway. The editor server
 * (packages/agent-server/src/acp-server.ts) has the same two.
 */
export const OPENAI_SMALL_MODEL = "gpt-6-luna";

/**
 * The model before the one above, or undefined from the day OpenAI ends it (developers.openai.com/api/docs/deprecations).
 * A start goes on with it when OpenAI refuses the newer one for the account. A server at an address of the person's own is
 * asked for it on any day, since OpenAI ends nothing there: such a caller passes `new Date(0)`.
 */
export function previousSmallOpenAiModel(now: Date = new Date()): string | undefined {
  return now.toISOString().slice(0, 10) < "2027-01-14" ? "gpt-4o-mini" : undefined;
}
