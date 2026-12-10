// The provider a live run uses: OMEGA_LIVE_MODEL=<vendor:model> picks any vendor Omega routes, and
// vertex:<model> picks Gemini on Vertex AI. The keyless tests never call this: they pass their own
// provider, and remove OMEGA_LIVE_MODEL from the environment first.
import { readFileSync } from "node:fs";
import {
  createProviderFromModel,
  createVertexGeminiProvider,
  requireVertexCredentialsPath,
  type ModelProvider
} from "@omega/core";

/** The variable each `vendor:` prefix reads its key from. */
const KEY_ENV: Readonly<Record<string, string>> = {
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

export function liveProvider(env: NodeJS.ProcessEnv = process.env): ModelProvider {
  const spec = env.OMEGA_LIVE_MODEL;
  if (spec === undefined || !spec.includes(":")) {
    throw new Error("Set OMEGA_LIVE_MODEL=<vendor:model>, for example openai:gpt-4o-mini.");
  }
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
  if (keyEnv !== undefined && !env[keyEnv]) {
    throw new Error(`OMEGA_LIVE_MODEL=${spec} needs ${keyEnv}.`); // core would only get a 401
  }
  return createProviderFromModel(spec, { env });
}
