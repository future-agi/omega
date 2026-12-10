import type { ModelRequest } from "./types.js";

/** Refuse an explicit policy rather than silently ignoring a vendor's unsupported equivalent. */
export function rejectParallelToolCalls(request: ModelRequest, providerId: string): void {
  if (request.parallelToolCalls !== undefined && (request.tools?.length ?? 0) > 0) {
    throw new Error(`Model provider ${providerId} does not support request parallelToolCalls on this transport.`);
  }
}
