// Showcase "An engineering team of agents": the provider every member runs on. Keyless runs build
// the default model, which the scripted stand-in answers. OMEGA_LIVE_MODEL=<vendor:model> picks any
// vendor Omega routes, and vertex:<model> picks Gemini on Vertex AI.
import { readFileSync } from "node:fs";
import {
  createProviderFromModel,
  createVertexGeminiProvider,
  requireVertexCredentialsPath,
  type ModelProvider
} from "@omega/core";

/** The variable each `vendor:` prefix reads its key from. */
export const KEY_ENV: Readonly<Record<string, string>> = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  claude: "ANTHROPIC_API_KEY",
  google: "GEMINI_API_KEY",
  gemini: "GEMINI_API_KEY",
  groq: "GROQ_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  xai: "XAI_API_KEY",
  grok: "XAI_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  mistral: "MISTRAL_API_KEY",
  azure: "AZURE_OPENAI_API_KEY"
};

/** The provider for `spec`. On a live run the vendor's key is checked first: core would send the
 * call and get a 401. */
export function providerFor(spec: string, env: NodeJS.ProcessEnv = process.env): ModelProvider {
  const vendor = spec.slice(0, spec.indexOf(":"));
  const model = spec.slice(spec.indexOf(":") + 1);
  if (vendor === "vertex") {
    const key = JSON.parse(readFileSync(requireVertexCredentialsPath(env), "utf8"));
    return createVertexGeminiProvider({
      serviceAccount: key,
      project: env.GOOGLE_CLOUD_PROJECT ?? key.project_id,
      location: "global",
      model,
      reasoningEffort: ""
    });
  }
  const keyEnv = KEY_ENV[vendor];
  if (env.OMEGA_LIVE_MODEL !== undefined && keyEnv !== undefined && !env[keyEnv]) {
    throw new Error(`OMEGA_LIVE_MODEL=${spec} needs ${keyEnv}.`);
  }
  return createProviderFromModel(spec, { env });
}

export async function main(spec = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  return providerFor(spec).id;
}

if (process.argv[1] === import.meta.filename) console.log(await main());
