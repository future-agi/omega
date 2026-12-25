/**
 * Where a local Ollama answers. `--backend ollama` (connect/backend.ts) and `--model ollama/<model>`
 * (providers/resolve-selection.ts) both read it here, so the two spellings reach the same server: the second
 * used to ignore OLLAMA_HOST and call localhost:11434. A leaf module, so neither import closes a cycle.
 */

/** The address Ollama listens on when OLLAMA_HOST is unset. */
export const OLLAMA_LOCAL_BASE_URL = "http://localhost:11434/v1";

/**
 * The chat-completions root `OLLAMA_HOST` names (the variable Ollama itself reads: `host:port`, or a URL, with or
 * without `/v1`), or undefined when the variable is unset or blank.
 */
export function ollamaHostBaseUrl(env: NodeJS.ProcessEnv): string | undefined {
  const configured = env.OLLAMA_HOST?.trim();
  if (configured === undefined || configured === "") return undefined;
  const url = withoutTrailingSlashes(/^[a-z][a-z0-9+.-]*:\/\//i.test(configured) ? configured : `http://${configured}`);
  return url.endsWith("/v1") ? url : `${url}/v1`;
}

// Imported last (hoisted) so the lines above keep their numbers. edge-runs.ts imports nothing, so this stays a leaf.
import { withoutTrailingSlashes } from "../edge-runs.js";
