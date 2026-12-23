import { mayRefuseOutputCap, type ModelProvider } from "@omega/core";

/**
 * Omega's own output cap for a summary request, as a spread: left out when the request could reach a route that takes
 * no cap (a ChatGPT sign-in refuses such a request before it is sent), so a long chat can still be compacted there.
 */
export function summaryOutputCap(
  provider: ModelProvider,
  maxOutputTokens: number,
): { readonly maxOutputTokens?: number } {
  return mayRefuseOutputCap(provider) ? {} : { maxOutputTokens };
}
