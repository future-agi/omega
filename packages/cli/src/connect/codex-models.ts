/**
 * The model ids the ChatGPT-account Codex backend (openai + oauth) accepts.
 *
 * models.dev never lists Codex-account slugs (`gpt-6-luna`, ...), so the catalog cannot
 * decide what this backend serves. Measured 2026-09-23: `--model gpt-6-luna` failed TUI startup with
 * `Unknown model "gpt-6-luna" for provider "openai"` while the same credential generated and streamed
 * on that model. Two sources, unioned:
 *
 * 1. {@link CODEX_SUPPORTED_MODELS} — the evidence-based static floor shipped with Omega.
 * 2. Codex CLI's own `models_cache.json` (`$CODEX_HOME` or `~/.codex`) — the list the backend handed
 *    the official client. Only `visibility: "list"` rows are offered, in the backend's priority order.
 *
 * The cache is read-only and fail-soft: a missing or malformed file yields the static floor.
 *
 * The same cache also carries each model's output-verbosity defaults ({@link codexModelVerbosity}).
 *
 * The cache reader and the verbosity lookup live in the leaf module `codex-catalog.ts` (re-exported
 * here), so `backend.ts` can use them without importing this module back.
 */
import { CODEX_SUPPORTED_MODELS } from "./backend.js";
import { readCodexCachedModels } from "./codex-catalog.js";

export { CODEX_VERBOSITY_ENV, codexModelVerbosity, codexModelsCachePath } from "./codex-catalog.js";

/** Listed model slugs from Codex CLI's cache, in the backend's priority order; `[]` when unreadable. */
export function readCodexListedModels(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  return readCodexCachedModels(env)
    .filter((m): m is { slug: string; visibility: unknown; priority: unknown } =>
      typeof m?.slug === "string" && m.slug.trim().length > 0 && m.visibility === "list")
    .map((m, index) => ({ slug: m.slug.trim(), rank: typeof m.priority === "number" ? m.priority : 1000 + index }))
    .sort((a, b) => a.rank - b.rank)
    .map((m) => m.slug);
}

/** Every model id the Codex backend accepts: the live cache first (backend order), then the static floor. */
export function codexSupportedModels(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  return [...new Set([...readCodexListedModels(env), ...CODEX_SUPPORTED_MODELS])];
}

/**
 * The models to offer a ChatGPT sign-in, in {@link codexSupportedModels} order. OpenAI ended the ones left out for it: GPT-5.5 on
 * 2026-10-14, GPT-5.6 Terra and Sol on 2026-12-23, except in workspaces with UAE inference residency
 * (developers.openai.com/codex/models, read that day). Whoever still has one can name it.
 */
export function codexOfferedModels(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  return codexSupportedModels(env).filter((id) => !CODEX_ENDED_MODELS.includes(id));
}

const CODEX_ENDED_MODELS: readonly string[] = ["gpt-5.5", "gpt-5.6-terra", "gpt-5.6-sol"];

/** True when `model` (bare or `openai/`-prefixed) is a Codex-backend model id. */
export function isCodexSupportedModel(model: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const bare = model.trim().replace(/^openai\//u, "");
  return codexSupportedModels(env).includes(bare);
}
