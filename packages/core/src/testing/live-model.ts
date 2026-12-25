/**
 * Keyless by default, live on request: `liveOrScripted` returns a scripted model unless
 * `OMEGA_LIVE_MODEL` names a real one, which it then builds behind a call cap. Nothing here makes a
 * network call; a provider only calls its vendor when the runtime asks it for a reply.
 *
 * Under `node --test` (Node sets `NODE_TEST_CONTEXT` in every test process and in the children it
 * starts) `OMEGA_LIVE_MODEL` is ignored. `OMEGA_LIVE_VERTEX=1` is not, so delete it in a test that must
 * stay keyless. Vitest sets no such variable: unset both before a vitest run.
 */
import { readFileSync } from "node:fs";
import { describeModelRoute } from "../model-route-description.js";
import { ChatCompletionsCompatibleProvider, createProviderFromModel, withRefusedRetry } from "../models.js";
import { createRetryingModelProvider, isRetryingModelProvider, type ModelRetryOptions } from "../model-retry.js";
import type { ModelProvider } from "../types.js";
import { createVertexGeminiProvider, vertexGeminiProviderId, type ServiceAccount } from "../vertex-auth.js";
import { VERTEX_CREDENTIAL_ENV_KEYS } from "../vertex-credentials.js";
import { withLiveCallBudget, type CallBudgetOptions, type CallBudgetedModel } from "./call-budget.js";
import { scriptedModel, type ScriptedModel, type ScriptedModelOptions } from "./scripted-model.js";

/** The environment a helper reads, in place of `process.env`. */
export type TestingEnv = Readonly<Record<string, string | undefined>>;

/**
 * Every variable live mode reads, except the vendors' own key variables and the two other Vertex AI
 * credential variables (`OMEGA_VERTEX_SA`, `GOOGLE_APPLICATION_CREDENTIALS`), which are read only once a
 * live model is named. Delete them all and a run is keyless: `for (const name of LIVE_ENV_VARS) delete env[name];`
 */
export const LIVE_ENV_VARS: readonly string[] = Object.freeze([
  "OMEGA_LIVE_MODEL",
  "OMEGA_LIVE_VERTEX",
  "OMEGA_LIVE_BASE_URL",
  "OMEGA_LIVE_API_KEY",
  "OMEGA_VERTEX_CREDS",
  "OMEGA_VERTEX_PROJECT",
  "OMEGA_VERTEX_LOCATION",
  "OMEGA_VERTEX_MODEL",
  "OMEGA_LIVE_SPEND_LOG"
]);

const DEFAULT_VERTEX_MODEL = "gemini-3.5-flash";

/**
 * The `<vendor>:<model>` a live run uses, or undefined for a keyless run. `OMEGA_LIVE_MODEL` wins when it
 * is set (and `env.NODE_TEST_CONTEXT` is not); without it, `OMEGA_LIVE_VERTEX=1` means `vertex:` plus
 * `OMEGA_VERTEX_MODEL` (default `gemini-3.5-flash`).
 */
export function liveModelSpec(env: TestingEnv = process.env): string | undefined {
  const named = liveEnv(env).OMEGA_LIVE_MODEL?.trim();
  if (named) return named;
  if (env.OMEGA_LIVE_VERTEX !== "1") return undefined;
  return `vertex:${env.OMEGA_VERTEX_MODEL || DEFAULT_VERTEX_MODEL}`;
}

/** True when this process runs on a real model: `liveModelSpec(env)` names one. */
export function isLive(env: TestingEnv = process.env): boolean {
  return liveModelSpec(env) !== undefined;
}

/**
 * The id the live provider will have, or undefined when the run is keyless: the `<vendor>:<model>` spec,
 * plus `@<location>` for a `vertex:` model outside the `global` location. It is the id the spend log
 * records, so print it where a run names its model. It builds no provider and reads no file.
 */
export function liveModelName(env: TestingEnv = process.env): string | undefined {
  const spec = liveModelSpec(env);
  const colon = spec?.indexOf(":") ?? -1;
  if (spec === undefined || spec.slice(0, colon).toLowerCase() !== "vertex") return spec;
  return vertexGeminiProviderId(spec.slice(colon + 1).trim(), env.OMEGA_VERTEX_LOCATION || "global");
}

/** Options for {@link createLiveModel}. */
export interface CreateLiveModelOptions {
  /**
   * Where every variable is read from: the vendor's key, the Vertex AI settings, `OMEGA_LIVE_BASE_URL`.
   *
   * @default process.env
   */
  readonly env?: TestingEnv;
  /**
   * The `fetch` the provider calls its vendor with, captured when it is built. For tests.
   *
   * @default globalThis.fetch
   */
  readonly fetch?: typeof fetch;
  /**
   * For the `openai-compatible:` route (OpenAI-style Chat Completions): set to `"user-message"` so images
   * a tool returns, such as a computer-use screenshot, reach the model as a `user` message after the tool
   * response. Without it those images are dropped. The `vertex:` route always sends them this way (every
   * Gemini model reads images). Other routes decide this from the model registry and ignore the option.
   */
  readonly toolResultImageBridge?: "user-message";
  /**
   * What a refusal for a missing key or key file offers besides setting it: the refusal then ends
   * `Set it, or <otherwise>.`, and an empty string ends it at the variable's name. Pass it when unsetting
   * `OMEGA_LIVE_MODEL` or `OMEGA_LIVE_VERTEX` would not make the run keyless, as in a script with no
   * scripted model.
   *
   * @default `unset <variable> to run keyless` when `OMEGA_LIVE_MODEL` or `OMEGA_LIVE_VERTEX` named the spec, else nothing
   */
  readonly otherwise?: string;
  /**
   * Retries a request the vendor refused (429, 408, 409, 502, 503, 504, 529), as `createProviderFromModel` does (3 retries,
   * `Retry-After` honoured up to a minute). `false` sends each call once. A call budget wrapped around
   * the model counts calls, not the attempts a retry made.
   *
   * @default on
   */
  readonly retry?: false | ModelRetryOptions;
}

/**
 * The provider for a live spec, built with no network call.
 *
 * - `<vendor>:<model>`: `createProviderFromModel`, once every variable `describeModelRoute` names for the
 *   route is set, so a missing key stops the run with the variable's name instead of a vendor's 401.
 * - `vertex:<model>`: Gemini on Vertex AI from a service-account key file (`OMEGA_VERTEX_CREDS`, else
 *   `OMEGA_VERTEX_SA`, else `GOOGLE_APPLICATION_CREDENTIALS`), in `OMEGA_VERTEX_PROJECT` or the key's
 *   project, at `OMEGA_VERTEX_LOCATION` (default `global`), with thinking off.
 * - `openai-compatible:<model>`: a Chat Completions server at `OMEGA_LIVE_BASE_URL` (Ollama, LM Studio,
 *   vLLM or a hosted one), with `OMEGA_LIVE_API_KEY` as its bearer token when it is set.
 *
 * The provider's id is {@link liveModelName}: the spec, plus `@<location>` for `vertex:` outside `global`.
 * A refusal names the variable (`OMEGA_LIVE_MODEL=<spec> needs ...`) only when `liveModelSpec(env)` is
 * `spec`; otherwise it names this call (`createLiveModel("<spec>") needs ...`).
 */
export function createLiveModel(spec: string, options: CreateLiveModelOptions = {}): ModelProvider {
  const provider = buildLiveModel(spec, options);
  return options.retry === false || isRetryingModelProvider(provider) || (options.retry === undefined && /^(off|0|false)$/i.test((options.env ?? process.env).OMEGA_MODEL_RETRY?.trim() ?? "")) ? provider : createRetryingModelProvider(provider, withRefusedRetry(options.retry ?? {}));
}

function buildLiveModel(spec: string, options: CreateLiveModelOptions): ModelProvider {
  const env = options.env ?? process.env;
  const fetchOption = options.fetch !== undefined ? { fetch: options.fetch } : {};
  const { asked, variable } = liveSwitch(spec, env);
  const colon = spec.indexOf(":");
  const vendor = colon > 0 ? spec.slice(0, colon).toLowerCase() : "";
  const model = colon > 0 ? spec.slice(colon + 1).trim() : "";
  if (vendor === "" || model === "") {
    throw new Error(`${asked}: name the model as <vendor>:<model>, such as openai:gpt-6-luna.`);
  }
  const bridge = options.toolResultImageBridge !== undefined ? { toolResultImageBridge: options.toolResultImageBridge } : {};
  // The Vertex provider is wrapped by createLiveModel's retry like any other: a refused token exchange or call is sent again.
  if (vendor === "vertex") return createVertexGeminiModel(spec, model, env, options.fetch, bridge, options.otherwise);
  if (vendor === "openai-compatible") {
    const baseUrl = env.OMEGA_LIVE_BASE_URL?.trim();
    if (!baseUrl) {
      throw new Error(`${asked} needs OMEGA_LIVE_BASE_URL: the server's OpenAI-style root, for example http://localhost:11434/v1 for Ollama.`);
    }
    const apiKey = env.OMEGA_LIVE_API_KEY?.trim();
    return new ChatCompletionsCompatibleProvider({ id: spec, baseUrl, model, ...(apiKey ? { apiKey } : {}), ...fetchOption, ...bridge });
  }
  let requiredEnv: readonly (readonly string[])[];
  try {
    requiredEnv = describeModelRoute(spec, { env }).requiredEnv;
  } catch (error) {
    throw new Error(`${asked}: ${(error as Error).message}`);
  }
  for (const group of requiredEnv) {
    // Without this check the request would go out with no key, and the vendor would answer 401.
    if (!group.some((name) => env[name]?.trim())) {
      const keyless = variable ? ` Set it, or unset ${variable} to run keyless.` : "";
      throw new Error(`${asked} needs ${group.join(" or ")}.${refusalEnd(options.otherwise, keyless)}`);
    }
  }
  return createProviderFromModel(spec, { env: { ...env }, ...fetchOption, ...(options.retry !== undefined ? { retry: options.retry } : {}) });
}

/** Options for {@link liveOrScripted}. */
export interface LiveOrScriptedOptions extends Omit<CallBudgetOptions, "spendLog"> {
  /** The scripted model to use when no live model is named. */
  readonly scripted: ScriptedModelOptions;
  /**
   * Where `OMEGA_LIVE_*`, the Vertex AI settings and the vendor's key are read from.
   *
   * @default process.env
   */
  readonly env?: TestingEnv;
}

/**
 * The scripted model, or the real model `OMEGA_LIVE_MODEL` names (see {@link liveModelSpec}) behind
 * `withCallBudget` with `maxCalls` (default 2). Live calls are logged to `OMEGA_LIVE_SPEND_LOG` when
 * it is set.
 */
export function liveOrScripted(options: LiveOrScriptedOptions): ScriptedModel | CallBudgetedModel {
  const { scripted, env = process.env, ...budget } = options;
  const spec = liveModelSpec(env);
  if (spec === undefined) return scriptedModel(scripted);
  return withLiveCallBudget(createLiveModel(spec, { env: liveEnv(env) }), budget);
}

/** `env` without `OMEGA_LIVE_MODEL` when it says it is a `node --test` process. */
function liveEnv(env: TestingEnv): TestingEnv {
  if (env.NODE_TEST_CONTEXT === undefined) return env;
  const { OMEGA_LIVE_MODEL: _ignoredUnderNodeTest, ...rest } = env;
  return rest;
}

/**
 * Who asked for `spec`, for error messages: the variable that named it, as the reader typed it, when
 * `liveModelSpec(env)` is this spec (`liveOrScripted`, or a caller passing `liveModelSpec()`); otherwise
 * the `createLiveModel` call, since a spec passed in code is no variable's doing.
 */
function liveSwitch(spec: string, env: TestingEnv): { readonly asked: string; readonly variable?: string } {
  if (liveModelSpec(env) !== spec.trim()) return { asked: `createLiveModel(${JSON.stringify(spec)})` };
  const named = Boolean(liveEnv(env).OMEGA_LIVE_MODEL?.trim());
  return named ? { asked: `OMEGA_LIVE_MODEL=${spec}`, variable: "OMEGA_LIVE_MODEL" } : { asked: "OMEGA_LIVE_VERTEX=1", variable: "OMEGA_LIVE_VERTEX" };
}

/** How a missing-variable refusal ends: the caller's `otherwise` when it passed one, else the keyless advice. */
function refusalEnd(otherwise: string | undefined, keyless: string): string {
  if (otherwise === undefined) return keyless;
  const advice = otherwise.trim().replace(/\.$/, "");
  return advice ? ` Set it, or ${advice}.` : "";
}

/** Gemini on Vertex AI from a service-account key file, with thinking off so each live call stays cheap. */
function createVertexGeminiModel(
  spec: string,
  model: string,
  env: TestingEnv,
  fetchImpl: typeof fetch | undefined,
  bridge: { readonly toolResultImageBridge?: "user-message" },
  otherwise: string | undefined
): ModelProvider {
  const source = VERTEX_CREDENTIAL_ENV_KEYS.find((name) => env[name]?.trim());
  if (source === undefined) {
    const { asked, variable } = liveSwitch(spec, env);
    throw new Error(
      `${asked} needs OMEGA_VERTEX_CREDS set to the path of a Vertex AI service-account key file ` +
        `(OMEGA_VERTEX_SA and GOOGLE_APPLICATION_CREDENTIALS are read too).${refusalEnd(otherwise, variable ? " Unset it to run keyless." : "")}`
    );
  }
  let serviceAccount: Partial<ServiceAccount> & { readonly project_id?: string };
  try {
    serviceAccount = parseJsonOfFile(readFileSync(env[source]!.trim(), "utf8"), env[source]!.trim()) as typeof serviceAccount;
  } catch (error) {
    throw new Error(`${source} could not be read as a service-account key (${(error as Error).message}).`);
  }
  if (typeof serviceAccount.client_email !== "string" || typeof serviceAccount.private_key !== "string") {
    throw new Error(`${source} does not look like a service-account key: client_email or private_key is missing.`);
  }
  const project = env.OMEGA_VERTEX_PROJECT || serviceAccount.project_id;
  if (!project) {
    throw new Error("Set OMEGA_VERTEX_PROJECT: the service-account key has no project_id.");
  }
  return createVertexGeminiProvider({
    serviceAccount: { client_email: serviceAccount.client_email, private_key: serviceAccount.private_key, ...(serviceAccount.token_uri ? { token_uri: serviceAccount.token_uri } : {}) },
    project,
    location: env.OMEGA_VERTEX_LOCATION || "global",
    model,
    reasoningEffort: "",
    ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {}),
    ...bridge
  });
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { parseJsonOfFile } from "@omega/memory/json-fault";
