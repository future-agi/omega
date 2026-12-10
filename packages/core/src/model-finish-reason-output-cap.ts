// Provider-native output-limit stops, shared by text completion, tool safety and trace summaries.
import { modelResponseFinishReasons } from "./model-finish-reason.js";
import type { ModelResponse, OutputTruncation } from "./types.js";

/** Chat Completions/Ollama, Anthropic/Bedrock/Gemini/Cohere, and Responses respectively. */
const OUTPUT_CAP_FINISH_REASONS: ReadonlySet<string> = new Set(["length", "max_tokens", "max_output_tokens"]);

/** Never inferred from prose, answer length or usage. Unknown provider endings stay unknown. */
export function modelResponseCutAtOutputCap(response: ModelResponse): boolean {
  return modelResponseOutputCapStop(response) !== undefined;
}

/** The provider's output-limit stop, verbatim, including through nested core modelRouter envelopes. */
export function modelResponseOutputCapStop(response: ModelResponse): string | undefined {
  return modelResponseFinishReasons(response).find((reason) => OUTPUT_CAP_FINISH_REASONS.has(reason.trim().toLowerCase()));
}

/** A small serializable outcome, safe to retain without copying vendor payloads or reasoning text. */
export function modelResponseOutputTruncation(response: ModelResponse): OutputTruncation | undefined {
  const providerStopReason = modelResponseOutputCapStop(response);
  return providerStopReason === undefined ? undefined : { reason: "output_limit", providerStopReason };
}
