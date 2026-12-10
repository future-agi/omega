// The provider a live run uses: OMEGA_LIVE_MODEL=<vendor:model> picks any vendor Omega routes,
// vertex:<model> picks Gemini on Vertex AI, and openai-compatible:<model> a server on your machine.
// The keyless tests never call this: they pass their own provider, and remove OMEGA_LIVE_MODEL
// from the environment first.
import { readFileSync } from "node:fs";
import {
  chatCompletionsModel,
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

const GEMINI_API = "https://generativelanguage.googleapis.com/v1beta/openai";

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
      reasoningEffort: "" // (1)
    });
  }
  if (vendor === "openai-compatible") {
    const baseUrl = env.OMEGA_LIVE_BASE_URL; // (2)
    if (!baseUrl) {
      throw new Error(`OMEGA_LIVE_MODEL=${spec} needs OMEGA_LIVE_BASE_URL, such as ` +
        "http://localhost:11434/v1 for Ollama.");
    }
    const apiKey = env.OMEGA_LIVE_API_KEY;
    return chatCompletionsModel({ id: spec, baseUrl, model, ...(apiKey ? { apiKey } : {}) });
  }
  const keyEnv = KEY_ENV[vendor];
  if (keyEnv !== undefined && !env[keyEnv]) {
    throw new Error(`OMEGA_LIVE_MODEL=${spec} needs ${keyEnv}.`); // core would only get a 401
  }
  if (vendor === "google" || vendor === "gemini") {
    return chatCompletionsModel({
      id: spec,
      baseUrl: GEMINI_API,
      model,
      apiKey: env[keyEnv!]!,
      thoughtSignatureFallback: true // (3)
    });
  }
  return createProviderFromModel(spec, { env });
}
