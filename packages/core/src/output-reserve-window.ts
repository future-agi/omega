import type { ModelProvider } from "./types.js";

/**
 * `deriveOutputReserveTokens`, and with `chosen` the same without the quarter of the window. Question and answer share the
 * window, so an output limit as large as the window would leave the question no room, and the provider would refuse the
 * call. A number that somebody set for the run is not lowered by it: `chosen` says that there is one. `least` and `most` are
 * the bounds of `model-output-reserve.ts`, which imports this file.
 */
export function outputReserveTokens(
  provider: ModelProvider,
  chosen: boolean,
  least: number,
  most: number,
): number | undefined {
  const window = positive(provider.limits?.contextTokens?.value);
  const quarter =
    window === undefined || chosen ? Number.POSITIVE_INFINITY : Math.max(1, Math.floor(window / 4));
  const declared = positive(provider.limits?.outputTokens?.value);
  if (declared !== undefined) return Math.min(Math.max(least, Math.min(declared, most)), quarter);
  if (provider.capabilities?.reasoning?.value === "yes") return Math.min(most, quarter);
  return quarter < least ? quarter : undefined;
}

function positive(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
