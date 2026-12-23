/**
 * Vendors with a Chat Completions route that prices a repeated start of a request lower. On these the text the runtime
 * adds to a turn stays where it was first shown, at the end of the user's message or of a tool's result, so that start
 * stays the same from one request to the next. Mistral is listed because its API refuses the text as a system message
 * behind a tool's result. A vendor not listed keeps the requests it had.
 */
const VENDORS: ReadonlySet<string> = new Set([
  "openrouter",
  "deepseek",
  "google",
  "gemini",
  "xai",
  "mistral",
]);

/** The Chat Completions options that keep a turn's added text in place for `vendor`; empty for any other vendor. */
export function vendorTurnHintOptions(vendor: string): { readonly keepsTurnHints?: true } {
  return VENDORS.has(vendor) ? { keepsTurnHints: true } : {};
}
