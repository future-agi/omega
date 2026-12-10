/**
 * `--provider`: which Omega `ModelProvider` the memory-eval answering and judge lanes call.
 *
 * The lanes always took a provider (`liveJudgeModel(provider)`); only the CLI hard-wired Codex OAuth.
 * The default stays `codex`, so a command that worked before builds the same provider and the same
 * report label. The other kinds build the providers the rest of Omega ships:
 *
 *  - `vertex` — Gemini on Vertex AI, with the service account the harness's `--embedder vertex` arm
 *    already reads (`OMEGA_VERTEX_CREDS`, `OMEGA_VERTEX_SA`, `GOOGLE_APPLICATION_CREDENTIALS`) and the
 *    project from `GOOGLE_CLOUD_PROJECT` or the key; location `GOOGLE_CLOUD_LOCATION`, else `global`.
 *  - `anthropic`, `openai`, `gemini`/`google`, `groq`, `openrouter`, `xai`/`grok`, `deepseek`,
 *    `mistral` — `createProviderFromModel("<kind>:<model>")`, which reads that vendor's API-key env var.
 *
 * This is still a LIVE model in every case: there is no stub kind. A test that needs a keyless model
 * injects one through `MemoryEvalCliDeps.provider` instead, which no command-line flag can reach.
 * Building a provider makes no network call; credentials are checked here so a missing key fails
 * before any lane runs rather than after the retrieval lanes have spent their time.
 */

import { createProviderFromModel, createVertexGeminiProvider, type ModelProvider } from "@omega/core";

import { createCodexProvider, readCodexCredential } from "./memory-eval-codex-model.js";
import { vertexEvalCredential } from "./memory-eval-embedder.js";

/** Vendor kinds routed through `createProviderFromModel`. */
export const MEMORY_EVAL_VENDOR_PROVIDERS = [
  "anthropic",
  "openai",
  "gemini",
  "google",
  "groq",
  "openrouter",
  "xai",
  "grok",
  "deepseek",
  "mistral"
] as const;

/** The API-key variable `createProviderFromModel` reads for each vendor kind, checked before any lane runs. */
const VENDOR_API_KEY_ENV: Readonly<Record<(typeof MEMORY_EVAL_VENDOR_PROVIDERS)[number], string>> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  gemini: "GEMINI_API_KEY",
  google: "GEMINI_API_KEY",
  groq: "GROQ_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  xai: "XAI_API_KEY",
  grok: "XAI_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  mistral: "MISTRAL_API_KEY"
};

/** Every `--provider` value, default first. */
export const MEMORY_EVAL_PROVIDER_KINDS = ["codex", "vertex", ...MEMORY_EVAL_VENDOR_PROVIDERS] as const;

/** The `--model` each kind uses when the flag is omitted; vendor kinds have none and require `--model`. */
export const MEMORY_EVAL_DEFAULT_MODELS: Readonly<Record<string, string>> = {
  codex: "gpt-5.6-terra",
  vertex: "gemini-3.5-flash"
};

export interface MemoryEvalProviderSetup {
  readonly provider: ModelProvider;
  /** The model id the reports name as answerer and judge. */
  readonly modelId: string;
  /** How the run reached the model, printed on the run's first line. */
  readonly route: string;
}

/** Seams for tests; production passes none. */
export interface MemoryEvalProviderDeps {
  readonly readCodexCredential?: typeof readCodexCredential;
}

/**
 * Resolve the `--provider` kind (default `codex`) and `--model` into a provider. Throws on an unknown
 * kind, a vendor kind without `--model`, or missing credentials.
 */
export async function resolveMemoryEvalProvider(
  kind: string | undefined,
  model: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  deps: MemoryEvalProviderDeps = {}
): Promise<MemoryEvalProviderSetup> {
  const chosen = (kind ?? "codex").trim().toLowerCase();
  if (!(MEMORY_EVAL_PROVIDER_KINDS as readonly string[]).includes(chosen)) {
    throw new Error(`Unknown --provider '${kind}'. Use one of: ${MEMORY_EVAL_PROVIDER_KINDS.join(", ")}.`);
  }
  const modelId = model ?? MEMORY_EVAL_DEFAULT_MODELS[chosen];
  if (modelId === undefined || modelId.trim() === "") {
    throw new Error(`--provider ${chosen} needs --model <id>; it has no default model.`);
  }
  if (chosen === "codex") {
    const credential = await (deps.readCodexCredential ?? readCodexCredential)();
    return { provider: createCodexProvider(modelId, credential), modelId, route: `Codex OAuth (${credential.origin})` };
  }
  if (chosen === "vertex") {
    const credential = vertexEvalCredential({ ...env });
    if (credential === undefined) {
      throw new Error(
        "--provider vertex needs a service-account key file (an absolute path in OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA or " +
          "GOOGLE_APPLICATION_CREDENTIALS) and a project (GOOGLE_CLOUD_PROJECT or the key's project_id)."
      );
    }
    const location = env.GOOGLE_CLOUD_LOCATION?.trim() || "global";
    const provider = createVertexGeminiProvider({
      serviceAccount: credential.serviceAccount,
      project: credential.project,
      location,
      model: modelId
    });
    return { provider, modelId, route: `Vertex AI (project ${credential.project}, location ${location})` };
  }
  const keyEnv = VENDOR_API_KEY_ENV[chosen as (typeof MEMORY_EVAL_VENDOR_PROVIDERS)[number]];
  if (!env[keyEnv]?.trim()) {
    throw new Error(`--provider ${chosen} needs ${keyEnv} in the environment.`);
  }
  const provider = createProviderFromModel(`${chosen}:${modelId}`, { env: { ...env } });
  return { provider, modelId, route: `${chosen} API key (${keyEnv})` };
}
