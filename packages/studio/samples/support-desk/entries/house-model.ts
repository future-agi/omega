// The samples' model: `vertex:gemini-3.5-flash`, the house model (one concern). The samples are written for it and
// never fall back to a fake model (STUDIO-10X OD-6). The real provider is built on the first call, reading the
// environment then, so the project loads and Studio starts with no key at all; a call with no Google credentials
// fails with one sentence that names the variables to set. A key that arrives later (set in the environment Studio's
// worker reads, as Add a model does) is used by the next call: the provider built is kept only while the credential it
// was built from is the one the environment names (the same file, unchanged, the same project and location). So a key
// Google refused is replaced by the one added after it, never kept for the session.

import { statSync } from "node:fs";
import {
  createProviderFromModel, resolveVertexCredentialsPath, VERTEX_CREDENTIAL_ENV_KEYS,
  type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent
} from "@omega/core";

/** The model every sample agent is written for. */
export const HOUSE_MODEL = "vertex:gemini-3.5-flash";

/** The modalities the Vertex Gemini provider accepts (core `vertex-gemini-stream.ts`). */
const VERTEX_GEMINI_SUPPORTS = ["text", "image", "file", "audio"] as const;

/**
 * A provider with the house model's id that builds the real Vertex provider on its first call. `env` is read at
 * call time (default `process.env`); `build` is core's `createProviderFromModel` unless a test passes its own.
 */
export function houseModel(options: {
  readonly model?: string;
  readonly env?: () => Readonly<Record<string, string | undefined>>;
  readonly build?: (model: string, env: Readonly<Record<string, string | undefined>>) => ModelProvider;
} = {}): ModelProvider {
  const model = options.model ?? HOUSE_MODEL;
  const readEnv = options.env ?? (() => process.env);
  const build = options.build ?? ((spec, env) => createProviderFromModel(spec, { env: { ...env } }));
  let built: { readonly provider: ModelProvider; readonly credential: string } | undefined;
  const real = (): ModelProvider => {
    const env = readEnv();
    const credential = credentialInUse(env);
    if (credential === undefined) throw new Error(missingCredentials(model));
    if (built !== undefined && built.credential === credential) return built.provider;
    built = undefined;
    const provider = build(model, env);
    built = { provider, credential };
    return provider;
  };
  return {
    id: model,
    supports: VERTEX_GEMINI_SUPPORTS,
    generate: (request: ModelRequest): Promise<ModelResponse> => {
      try { return real().generate(request); } catch (error) { return Promise.reject(error); }
    },
    // The Vertex Gemini provider streams; this delegates to it, built on the first call like generate().
    stream: (request: ModelRequest): AsyncIterable<ModelStreamEvent> => ({
      async *[Symbol.asyncIterator]() { yield* real().stream!(request); }
    })
  };
}

/**
 * Which credential a call would use, as one string: the file the first set Vertex variable names (core's order), its
 * size and last change (a key file replaced in place is a new key), and the project and location the environment sets.
 * Undefined when no variable is set. Never the file's contents.
 */
export function credentialInUse(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const file = resolveVertexCredentialsPath(env);
  if (file === undefined) return undefined;
  let stamp = "unreadable";
  try { const stat = statSync(file); stamp = `${stat.size}:${stat.mtimeMs}`; } catch { /* the build says why */ }
  return [file, stamp, env.GOOGLE_CLOUD_PROJECT?.trim() ?? "", env.GOOGLE_CLOUD_LOCATION?.trim() ?? ""].join("\u0000");
}

/** The one sentence a call says when no credential is set (names only, never a value). */
export function missingCredentials(model: string): string {
  return `${model} needs Google credentials, and none were found: set ${VERTEX_CREDENTIAL_ENV_KEYS.join(" or ")} ` +
    "to a service-account key file, then run it again.";
}
