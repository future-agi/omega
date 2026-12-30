// The provider 05-analyst.ts uses when you run it yourself, with a real model:
//   node 05-analyst.ts "<question>"                              OpenAI (OPENAI_API_KEY)
//   node 05-analyst.ts "<question>" anthropic:claude-sonnet-4-6
//   OMEGA_LIVE_VERTEX=1 OMEGA_VERTEX_CREDS=/path/to/key.json node 05-analyst.ts "<question>"
// The keyless tests never call this: they pass their own provider to each step's main().
import type { ModelProvider } from "@future-agi/omega-core";
import { createLiveModel, liveModelSpec } from "@future-agi/omega-core/testing";

/** A `vendor:model` id, such as `anthropic:claude-sonnet-4-6`: lowercase vendor, colon, no spaces. */
export const isModelId = (arg: string) => /^[a-z]+:\S+$/.test(arg);

/**
 * The `vendor:model` id after the question, else the one OMEGA_LIVE_MODEL names, else Gemini on Vertex AI
 * when OMEGA_LIVE_VERTEX=1, else OpenAI. A missing key stops the run with the variable's name before any
 * request leaves, instead of the vendor's 401.
 */
export function providerFromCommandLine(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env
): ModelProvider {
  const model = argv.slice(3).find(isModelId); // argv[2] is the question
  const otherwise = `pass another vendor:model id: see "Run it on a real model" on the tutorial's page`;
  return createLiveModel(model ?? liveModelSpec(env) ?? "openai:gpt-6-luna", { env, otherwise });
}
