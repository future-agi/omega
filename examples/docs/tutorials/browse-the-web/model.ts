// What a tutorial step uses when you run its file yourself: a real model, and the two practice sites.
//   node <step>.ts                         OpenAI (OPENAI_API_KEY)
//   node <step>.ts anthropic:claude-sonnet-4-6
//   OMEGA_LIVE_VERTEX=1 OMEGA_VERTEX_CREDS=/path/to/key.json node <step>.ts   Gemini on Vertex AI
// The keyless tests never call this: they pass their own sites and provider to each step's main().
import type { ModelProvider } from "@future-agi/omega-core";
import { createLiveModel, liveModelSpec } from "@future-agi/omega-core/testing";
import { startPracticeSites, type PracticeSites } from "./sites.ts";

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

/** Start the practice sites on loopback, run `run`, print what each site received, stop them. */
export async function withPracticeSites<T>(run: (sites: PracticeSites) => Promise<T>): Promise<T> {
  const sites = await startPracticeSites();
  try {
    const result = await run(sites);
    console.log(`the shop received: ${sites.shopRequests.join(", ") || "nothing"}`);
    console.log(`the other site received: ${sites.otherRequests.join(", ") || "nothing"}`);
    return result;
  } finally {
    await sites.close();
  }
}
