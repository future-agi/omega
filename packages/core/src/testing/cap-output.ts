/**
 * Cap the output a live test may ask a vendor for. Free and trial tiers (Groq, Cohere, OpenRouter) refuse a
 * request that asks for more output tokens than the tier allows per minute, so a live scenario wraps its model
 * with `capOutputTokens(model, 1024)`; a smaller `maxOutputTokens` already on the request is kept.
 */
import type { ModelProvider, ModelRequest } from "../types.js";

/** The same provider, with every request's `maxOutputTokens` lowered to at most `limit`. */
export function capOutputTokens<T extends ModelProvider>(provider: T, limit: number): T {
  const capped = (request: ModelRequest): ModelRequest => carryProviderRequestMask(maskModelRequestForProvider(request), {
    ...request,
    maxOutputTokens: Math.min(request.maxOutputTokens ?? limit, limit)
  });
  const wrapped = Object.create(provider) as T;
  Object.defineProperty(wrapped, "generate", { value: (request: ModelRequest) => provider.generate(capped(request)) });
  if (typeof provider.stream === "function") {
    Object.defineProperty(wrapped, "stream", { value: (request: ModelRequest) => provider.stream!(capped(request)) });
  }
  return wrapped;
}

/** The cap a vendor's tier needs (undefined = none): the free and trial tiers. */
export function liveOutputCap(vendor: string): number | undefined {
  if (vendor === "openrouter") return 256;
  if (vendor === "groq" || vendor === "cohere") return 1024;
  return undefined;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskModelRequestForProvider, carryProviderRequestMask } from "../provider-secret-mask.js";
