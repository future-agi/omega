import { configuredOAuthProviderIds } from "./providers.js";
import type { ConnectVendor } from "./store.js";

/**
 * Zero-dependency per-vendor metadata table. Kept separate from `backend.ts` (which imports
 * `@omega/core` model providers) so lightweight CLI commands (`omega login`, `omega doctor`,
 * `omega gateway`, help rendering) never load the 1,600-module `@omega/core` graph just to
 * look up vendor names, aliases, or API-key env vars.
 */
export interface VendorProfile {
  readonly label: string;
  readonly defaultModel: string;
  readonly apiKeyEnv: string;
  /**
   * Vertex uses the Google Cloud ADC file/token flow rather than an API key; a subscription vendor signs in
   * only with its OAuth login, so no API-key environment variable makes it ready.
   */
  readonly authKind?: "adc" | "subscription";
  /** Additional API-key env var aliases checked after `apiKeyEnv` (e.g. `ANTHROPIC_AUTH_TOKEN`). */
  readonly apiKeyEnvAliases?: readonly string[]; /** The alias other programs set too: see {@link vendorsByEnvKey}. */ readonly sharedKeyEnv?: string;
  readonly modelEnv: string;
  readonly kind: "anthropic" | "openai-responses" | "openai-compatible" | "vertex";
  /** Base URL for `openai-compatible` vendors (the chat-completions endpoint). */
  readonly baseUrl?: string;
  /** Extra `--backend`/`login` aliases beyond the vendor id itself. */
  readonly aliases?: readonly string[];
  /** A LOCAL, keyless server (Ollama / LM Studio): no API key is required. */
  readonly keyless?: boolean;
}

export const VENDOR_PROFILES: Record<ConnectVendor, VendorProfile> = {
  anthropic: {
    label: "Anthropic (Claude)",
    defaultModel: "claude-opus-5-6",
    apiKeyEnv: "ANTHROPIC_API_KEY",
    apiKeyEnvAliases: ["ANTHROPIC_AUTH_TOKEN"],
    modelEnv: "OMEGA_ANTHROPIC_MODEL",
    kind: "anthropic",
    aliases: ["claude"]
  },
  openai: {
    label: "OpenAI",
    defaultModel: "gpt-6.2-sol",
    apiKeyEnv: "OPENAI_API_KEY",
    modelEnv: "OMEGA_OPENAI_MODEL",
    kind: "openai-responses",
    aliases: ["codex", "gpt"]
  },
  "openai-chatgpt": {
    label: "ChatGPT subscription (token sharing)",
    defaultModel: "gpt-6-luna",
    apiKeyEnv: "OPENAI_API_KEY",
    modelEnv: "OMEGA_OPENAI_MODEL",
    kind: "openai-responses",
    authKind: "subscription",
    aliases: ["chatgpt-subscription"]
  },
  google: {
    label: "Google (Gemini)",
    defaultModel: "gemini-3.5-flash-lite",
    apiKeyEnv: "GEMINI_API_KEY", apiKeyEnvAliases: ["GOOGLE_API_KEY"], sharedKeyEnv: "GOOGLE_API_KEY",
    modelEnv: "OMEGA_GOOGLE_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    aliases: ["gemini"]
  },
  groq: {
    label: "Groq",
    defaultModel: "openai/gpt-oss-120b",
    apiKeyEnv: "GROQ_API_KEY",
    modelEnv: "OMEGA_GROQ_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.groq.com/openai/v1"
  },
  openrouter: {
    label: "OpenRouter",
    defaultModel: "openai/gpt-6-luna",
    apiKeyEnv: "OPENROUTER_API_KEY",
    modelEnv: "OMEGA_OPENROUTER_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://openrouter.ai/api/v1"
  },
  poe: {
    label: "Poe",
    defaultModel: "claude-sonnet-5.5",
    apiKeyEnv: "POE_API_KEY",
    modelEnv: "OMEGA_POE_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.poe.com/v1"
  },
  xai: {
    label: "xAI (Grok)",
    defaultModel: "grok-4.3",
    apiKeyEnv: "XAI_API_KEY",
    modelEnv: "OMEGA_XAI_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.x.ai/v1",
    aliases: ["grok"]
  },
  deepseek: {
    label: "DeepSeek",
    defaultModel: "deepseek-flash",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    modelEnv: "OMEGA_DEEPSEEK_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1"
  },
  mistral: {
    label: "Mistral",
    defaultModel: "mistral-large-latest",
    apiKeyEnv: "MISTRAL_API_KEY",
    modelEnv: "OMEGA_MISTRAL_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.mistral.ai/v1"
  },
  qwen: {
    label: "Qwen (Alibaba)",
    defaultModel: "qwen4-max",
    apiKeyEnv: "DASHSCOPE_API_KEY",
    modelEnv: "OMEGA_QWEN_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    aliases: ["dashscope", "alibaba", "tongyi"]
  },
  moonshot: {
    label: "Moonshot (Kimi)",
    defaultModel: "kimi-k3.1-pro",
    apiKeyEnv: "MOONSHOT_API_KEY",
    modelEnv: "OMEGA_MOONSHOT_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.moonshot.ai/v1",
    aliases: ["kimi"]
  },
  zai: {
    label: "Z.AI (GLM)",
    defaultModel: "glm-5.3-flashx",
    apiKeyEnv: "ZAI_API_KEY",
    modelEnv: "OMEGA_ZAI_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.z.ai/api/paas/v4",
    aliases: ["glm", "zhipu"]
  },
  nvidia: {
    label: "NVIDIA NIM",
    defaultModel: "nvidia/nemotron-3-ultra-550b-a55b",
    apiKeyEnv: "NVIDIA_API_KEY",
    modelEnv: "OMEGA_NVIDIA_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    aliases: ["nim", "nemotron"]
  },
  together: {
    label: "Together AI",
    defaultModel: "zai-org/GLM-5.3-Flash",
    apiKeyEnv: "TOGETHER_API_KEY",
    modelEnv: "OMEGA_TOGETHER_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.together.xyz/v1",
    aliases: ["togetherai"]
  },
  fireworks: {
    label: "Fireworks AI",
    defaultModel: "accounts/fireworks/models/glm-5p3-flash",
    apiKeyEnv: "FIREWORKS_API_KEY",
    modelEnv: "OMEGA_FIREWORKS_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.fireworks.ai/inference/v1",
    aliases: ["fireworksai"]
  },
  cerebras: {
    label: "Cerebras",
    defaultModel: "gpt-oss-120b",
    apiKeyEnv: "CEREBRAS_API_KEY",
    modelEnv: "OMEGA_CEREBRAS_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.cerebras.ai/v1"
  },
  perplexity: {
    label: "Perplexity",
    defaultModel: "sonar",
    apiKeyEnv: "PERPLEXITY_API_KEY",
    modelEnv: "OMEGA_PERPLEXITY_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.perplexity.ai",
    aliases: ["pplx", "sonar"]
  },
  ollama: {
    label: "Ollama (local)",
    defaultModel: "llama3.3",
    apiKeyEnv: "OLLAMA_API_KEY",
    modelEnv: "OMEGA_OLLAMA_MODEL",
    kind: "openai-compatible",
    baseUrl: "http://localhost:11434/v1",
    keyless: true
  },
  lmstudio: {
    label: "LM Studio (local)",
    defaultModel: "local-model",
    apiKeyEnv: "LMSTUDIO_API_KEY",
    modelEnv: "OMEGA_LMSTUDIO_MODEL",
    kind: "openai-compatible",
    baseUrl: "http://localhost:1234/v1",
    keyless: true,
    aliases: ["lm-studio", "lms"]
  },
  huggingface: {
    label: "Hugging Face",
    defaultModel: "meta-llama/Llama-3.3-70B-Instruct",
    apiKeyEnv: "HF_TOKEN",
    modelEnv: "OMEGA_HUGGINGFACE_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://router.huggingface.co/v1",
    aliases: ["hf"]
  },
  baseten: {
    label: "Baseten",
    defaultModel: "openai/gpt-oss-120b",
    apiKeyEnv: "BASETEN_API_KEY",
    modelEnv: "OMEGA_BASETEN_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://inference.baseten.co/v1"
  },
  nebius: {
    label: "Nebius Token Factory",
    defaultModel: "google/gemma-3-27b-it",
    apiKeyEnv: "NEBIUS_API_KEY",
    modelEnv: "OMEGA_NEBIUS_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.tokenfactory.nebius.com/v1"
  },
  upstage: {
    label: "Upstage (Solar)",
    defaultModel: "solar-pro-4",
    apiKeyEnv: "UPSTAGE_API_KEY",
    modelEnv: "OMEGA_UPSTAGE_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.upstage.ai/v1/solar",
    aliases: ["solar"]
  },
  ai21: {
    label: "AI21 Labs (Jamba)",
    defaultModel: "jamba-mini",
    apiKeyEnv: "AI21_API_KEY",
    modelEnv: "OMEGA_AI21_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.ai21.com/studio/v1",
    aliases: ["jamba"]
  },
  siliconflow: {
    label: "SiliconFlow",
    defaultModel: "Qwen/Qwen2.5-7B-Instruct",
    apiKeyEnv: "SILICONFLOW_API_KEY",
    modelEnv: "OMEGA_SILICONFLOW_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.siliconflow.com/v1"
  },
  sarvam: {
    label: "Sarvam AI",
    defaultModel: "sarvam-105b",
    apiKeyEnv: "SARVAM_API_KEY",
    modelEnv: "OMEGA_SARVAM_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.sarvam.ai/v1"
  },
  deepinfra: {
    label: "Deep Infra",
    defaultModel: "meta-llama/Llama-3.3-70B-Instruct-Turbo",
    apiKeyEnv: "DEEPINFRA_API_KEY",
    modelEnv: "OMEGA_DEEPINFRA_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.deepinfra.com/v1/openai",
    aliases: ["deep-infra"]
  },
  sambanova: {
    label: "SambaNova",
    defaultModel: "MiniMax-M3.1-Flash",
    apiKeyEnv: "SAMBANOVA_API_KEY",
    modelEnv: "OMEGA_SAMBANOVA_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.sambanova.ai/v1",
    aliases: ["sambanova-cloud"]
  },
  aimlapi: {
    label: "AI/ML API",
    defaultModel: "google/gemma-3-4b-it",
    apiKeyEnv: "AIMLAPI_API_KEY",
    modelEnv: "OMEGA_AIMLAPI_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.aimlapi.com/v1",
    aliases: ["aiml"]
  },
  clova: {
    label: "Naver CLOVA Studio",
    defaultModel: "HCX-005",
    apiKeyEnv: "CLOVASTUDIO_API_KEY", apiKeyEnvAliases: ["CLOVA_API_KEY"],
    modelEnv: "OMEGA_CLOVA_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://clovastudio.stream.ntruss.com/v1/openai",
    aliases: ["naver", "clovastudio", "hyperclova"]
  },
  featherless: {
    label: "Featherless AI",
    defaultModel: "meta-llama/Meta-Llama-3.1-8B-Instruct",
    apiKeyEnv: "FEATHERLESS_API_KEY",
    modelEnv: "OMEGA_FEATHERLESS_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.featherless.ai/v1"
  },
  telnyx: {
    label: "Telnyx Inference",
    defaultModel: "zai-org/GLM-5.3-Flash",
    apiKeyEnv: "TELNYX_API_KEY",
    modelEnv: "OMEGA_TELNYX_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.telnyx.com/v2/ai/openai"
  },
  apertis: {
    label: "Apertis",
    defaultModel: "gpt-6-luna",
    apiKeyEnv: "APERTIS_API_KEY",
    modelEnv: "OMEGA_APERTIS_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.apertis.ai/v1"
  },
  doubleword: {
    label: "Doubleword",
    defaultModel: "deepseek-ai/DeepSeek-V4-Flash-0731",
    apiKeyEnv: "DOUBLEWORD_API_KEY",
    modelEnv: "OMEGA_DOUBLEWORD_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.doubleword.ai/v1"
  },
  "github-copilot": {
    label: "GitHub Copilot",
    // For an account whose list can not be read. The newest model that every paid plan has, that is not kept off for companies at first, and
    // that answers at the address of the chat:
    // docs.github.com/en/copilot/reference/ai-models/supported-models, read 2026-12-26.
    defaultModel: "claude-sonnet-5.6",
    apiKeyEnv: "GITHUB_TOKEN",
    modelEnv: "OMEGA_GITHUB_COPILOT_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://api.githubcopilot.com",
    aliases: ["copilot", "github"]
  },
  "snowflake-cortex": {
    label: "Snowflake Cortex",
    defaultModel: "llama3.1-70b",
    apiKeyEnv: "SNOWFLAKE_CORTEX_PAT",
    modelEnv: "OMEGA_SNOWFLAKE_CORTEX_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://${SNOWFLAKE_ACCOUNT}.snowflakecomputing.com/api/v2/cortex/v1"
  },
  opencode: {
    label: "OpenCode",
    defaultModel: "big-pickle",
    apiKeyEnv: "OPENCODE_API_KEY",
    modelEnv: "OMEGA_OPENCODE_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://opencode.ai/zen/v1"
  },
  vertex: {
    label: "Google Vertex AI (gcloud ADC)",
    defaultModel: "gemini-3.5-flash",
    apiKeyEnv: "GOOGLE_APPLICATION_CREDENTIALS",
    modelEnv: "OMEGA_AGENT_LOOP_MODEL",
    kind: "vertex",
    authKind: "adc",
    aliases: ["vertex-ai", "gcp-vertex"]
  },
  azure: {
    label: "Azure OpenAI / AI Services",
    defaultModel: "azure-deployment",
    apiKeyEnv: "AZURE_OPENAI_API_KEY",
    modelEnv: "AZURE_OPENAI_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://{resource}.openai.azure.com",
    aliases: ["azure-openai", "azure-ai"]
  },
  gitlab: {
    label: "GitLab Duo / Agent Platform",
    defaultModel: "duo-chat",
    apiKeyEnv: "GITLAB_TOKEN",
    modelEnv: "OMEGA_GITLAB_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://cloud.gitlab.com/ai/v1/proxy/openai/v1"
  },
  digitalocean: {
    label: "DigitalOcean GenAI",
    defaultModel: "openai-gpt-oss-120b",
    apiKeyEnv: "DIGITALOCEAN_ACCESS_TOKEN",
    apiKeyEnvAliases: ["DIGITALOCEAN_API_KEY", "DO_INFERENCE_API_KEY"],
    modelEnv: "OMEGA_DIGITALOCEAN_MODEL",
    kind: "openai-compatible",
    baseUrl: "https://inference.do-ai.run/v1",
    aliases: ["do-genai", "do-ai"]
  }
};

/** All vendor ids Connect knows (native + OpenAI-compatible). */
// Vertex is a native local backend with a separate google/vertex registry route. Keep it out of the
// OpenAI-compatible provider list while exposing it to auth and backend argument resolution.
export const CONNECT_VENDORS = Object.keys(VENDOR_PROFILES).filter((vendor) => vendor !== "vertex") as readonly ConnectVendor[];
export const NATIVE_CONNECT_VENDORS = ["vertex"] as const satisfies readonly ConnectVendor[];
/** Single-source total count of built-in Omega Connect vendors (cloud + local). */
export const CONNECT_VENDOR_COUNT = CONNECT_VENDORS.length;
/** Single-source count of cloud Connect vendors (excluding keyless local servers). */
export const CONNECT_CLOUD_VENDOR_COUNT = CONNECT_VENDORS.filter((vendor) => VENDOR_PROFILES[vendor].keyless !== true).length;

/** Default model per vendor (overridable by `--model` or the vendor's `OMEGA_*_MODEL`). */
export const DEFAULT_MODELS: Record<ConnectVendor, string> = Object.fromEntries(
  CONNECT_VENDORS.map((vendor) => [vendor, VENDOR_PROFILES[vendor].defaultModel])
) as Record<ConnectVendor, string>;

/** Env var holding a vendor's API key (the Mode C fallback when no stored credential exists). */
export const API_KEY_ENV: Record<ConnectVendor, string> = Object.fromEntries(
  CONNECT_VENDORS.map((vendor) => [vendor, VENDOR_PROFILES[vendor].apiKeyEnv])
) as Record<ConnectVendor, string>;

export const MODEL_ENV: Record<ConnectVendor, string> = Object.fromEntries(
  CONNECT_VENDORS.map((vendor) => [vendor, VENDOR_PROFILES[vendor].modelEnv])
) as Record<ConnectVendor, string>;

/** The vendor a `--backend` flag selects. "echo"/"gateway" are handled by the chat loop's other branches. */
export function vendorForBackend(backend: string | undefined): ConnectVendor | undefined {
  if (backend === undefined) {
    return undefined;
  }
  const needle = backend.trim().toLowerCase();
  const builtin = [...CONNECT_VENDORS, ...NATIVE_CONNECT_VENDORS].find(
    (vendor) => vendor === needle || (VENDOR_PROFILES[vendor].aliases ?? []).includes(needle)
  );
  return builtin ?? configuredOAuthProviderIds().find((vendor) => vendor === needle);
}

/** All API-key env var names accepted for `vendor`, primary first. */
export function vendorApiKeyEnvNames(vendor: ConnectVendor): readonly string[] {
  const profile = VENDOR_PROFILES[vendor];
  if (profile === undefined || profile.authKind === "subscription") return [];
  return profile.apiKeyEnvAliases !== undefined && profile.apiKeyEnvAliases.length > 0
    ? [profile.apiKeyEnv, ...profile.apiKeyEnvAliases]
    : [profile.apiKeyEnv];
}

/** First non-empty API-key env var set for `vendor` (checks primary then aliases, e.g. `ANTHROPIC_AUTH_TOKEN`). */
export function vendorEnvApiKey(
  vendor: ConnectVendor,
  env: Readonly<Record<string, string | undefined>>
): { readonly envVar: string; readonly value: string; readonly shared?: true } | undefined {
  for (const name of vendorApiKeyEnvNames(vendor)) {
    const raw = Object.hasOwn(env, name) ? env[name] : undefined;
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (trimmed.length > 0) {
      return { envVar: name, value: trimmed, ...(name === VENDOR_PROFILES[vendor].sharedKeyEnv ? { shared: true as const } : {}) };
    }
  }
  return undefined;
}

/** Normalize an Anthropic base URL so `AnthropicMessagesProvider` appends `/v1/messages` without double `/v1`. */
export function normalizeAnthropicBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  return trimmed.replace(/\/v1(?:\/messages)?$/iu, "");
}

/** Configured `ANTHROPIC_BASE_URL` override (normalized), or `undefined` when unset/blank. */
export function anthropicBaseUrlFromEnv(
  env: Readonly<Record<string, string | undefined>>
): string | undefined {
  const raw = Object.hasOwn(env, "ANTHROPIC_BASE_URL") ? env["ANTHROPIC_BASE_URL"] : undefined;
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed.length === 0) return undefined;
  return normalizeAnthropicBaseUrl(trimmed);
}

/**
 * The vendors in the order a chat that names none looks for a key in the environment. `GOOGLE_API_KEY` may belong to Maps
 * or another Google service, so a vendor found only through such a shared name comes last: it never takes the place of
 * another provider. For the same reason every key or sign-in saved for the vendor itself (`saved`) is used before it.
 */
export function vendorsByEnvKey(env: Readonly<Record<string, string | undefined>>, saved?: { has(vendor: ConnectVendor): boolean }): readonly ConnectVendor[] {
  const last = CONNECT_VENDORS.filter((vendor) => saved?.has(vendor) !== true && vendorEnvApiKey(vendor, env)?.shared === true);
  return last.length === 0 ? CONNECT_VENDORS : [...CONNECT_VENDORS.filter((vendor) => !last.includes(vendor)), ...last];
}

/**
 * The host of each vendor's own service, and of the Future AGI gateway. Of an address with a part to fill in
 * (`https://{resource}.openai.azure.com`) it is what follows that part. A server on the person's own computer is nobody's.
 */
const VENDOR_HOSTS: readonly (readonly [host: string, vendor: ConnectVendor | "gateway"])[] = [
  ["futureagi.com", "gateway"],
  ["api.openai.com", "openai"],
  ["api.anthropic.com", "anthropic"],
  ...(Object.entries(VENDOR_PROFILES) as [ConnectVendor, VendorProfile][]).flatMap(([vendor, { baseUrl, keyless }]) => {
    const host = keyless === true ? undefined : /^https:\/\/(?:[^/]*\}\.)?([^/:{}]+)/u.exec(baseUrl ?? "")?.[1];
    return host === undefined ? [] : [[host, vendor] as const];
  })
];

/** The vendor whose own service answers at `address`, also at a name under its host (`eu.api.openai.com`); `gateway` is Future AGI. */
export function vendorAtAddress(address: string | undefined): ConnectVendor | "gateway" | undefined {
  if (address === undefined) return undefined;
  // Read as a request reads it: `https:host` and `https:/host` go to that host too. OLLAMA_HOST can be a bare host with a port.
  const web = URL.canParse(address) && /^https?:$/u.test(new URL(address).protocol);
  const url = web ? address : `https://${address}`;
  if (!URL.canParse(url)) return undefined;
  const host = new URL(url).hostname.toLowerCase().replace(/\.+$/u, "");
  return VENDOR_HOSTS.find(([own]) => host === own || host.endsWith(`.${own}`))?.[1];
}
