// The provider a tutorial step uses when you run its file yourself, with a real model:
//   node <step>.ts                         OpenAI (OPENAI_API_KEY)
//   node <step>.ts anthropic:claude-sonnet-4-6
//   OMEGA_LIVE_VERTEX=1 OMEGA_VERTEX_CREDS=/path/to/key.json node <step>.ts   Gemini on Vertex AI
// The keyless tests never call this: they pass their own provider to each step's main().
import type { ModelProvider } from "@future-agi/omega-core";
import { createLiveModel, liveModelSpec } from "@future-agi/omega-core/testing";

/**
 * The `vendor:model` id on the command line, else the one OMEGA_LIVE_MODEL names, else Gemini on Vertex AI
 * when OMEGA_LIVE_VERTEX=1, else OpenAI. A missing key stops the run with the variable's name before any
 * request leaves, instead of the vendor's 401.
 */
export function providerFromCommandLine(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env
): ModelProvider {
  const model = argv.slice(2).find((arg) => /^[a-z]+:/.test(arg));
  const otherwise = `pass another vendor:model id: see "Run it on a real model" on the tutorial's page`;
  return createLiveModel(model ?? liveModelSpec(env) ?? "openai:gpt-6-luna", { env, otherwise });
}

/** The first command-line argument that is not a `vendor:model` id: a folder or file to read. */
export function pathFromCommandLine(argv: readonly string[] = process.argv): string | undefined {
  return argv.slice(2).find((arg) => !/^[a-z]+:/.test(arg));
}
