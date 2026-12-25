// One model call for Try this call, made where the entry's code lives: one concern. Under `omega dev` that is the
// worker (it holds the project's apps and their providers, and the keys given this session); in a server started in
// process it is this process. The provider is the app's own for the model id (a project may provide models under its own
// ids), else, for a `vendor:model` id, the one core builds from the environment, as a run would. The call is sent once,
// with the tools offered as schemas only: this module never runs a tool, whatever the model asks for. Everything that
// crosses here is JSON, because under `omega dev` it crosses the worker's channel. While Core's one-key route is there
// (one-key.ts), a futureagi:<catalogue-id> model goes through the one key read from the same environment, so the key
// never crosses the channel: refused before any call when the key or the gateway URL will not do, else sent once to
// the gateway, whose refusals are said in Studio's words by their error.code. With that route off (oneKeyRoute: false), a
// vendor:model id whose vendor credential is not in the environment has no provider either: it is refused before Core
// builds a keyless one (keys/one-key.ts, studioVendorCredentialRefusal), like any model nobody provides. Any error text
// is passed on with the one key taken out.

import { createProviderFromModel, describeModelRoute, modelRequestServiceTier, modelResponseServiceTier, type AgentSpec, type Message, type ModelProvider, type ModelRequest, type ModelToolSchema, type ModelUsage } from "@omega/core";
import type { StudioCallTryResult } from "@omega/studio-protocol";
import { createExactValueRedactor, type StudioRedactor } from "../http/redaction.js";
import { checkStudioKey, KEY_CHECK_MS } from "../keys/key-check.js";
import {
  CORE_ONE_KEY_ROUTE_AVAILABLE, ONE_KEY_MESSAGES, ONE_KEY_PROVIDER, isStudioNoCredentialError, oneKeyManagedFailureWords, oneKeySecretValues, oneKeySetValue, oneKeyTryRoute,
  studioVendorCredentialRefusal
} from "../keys/one-key.js";
import type { StudioWorkflowFixture } from "../server.js";
import { runsOnThisMachine } from "../prices/local-model.js";
import { hostRelayEnvironment } from "../boundary/host-launch-environment.js";

/** What one try sends: the agent it is made for, the prompt, the tools offered (schemas only) and its settings. */
export interface StudioTryModelRequest {
  readonly entryId: string;
  readonly model: string;
  readonly agent: AgentSpec;
  readonly messages: readonly Message[];
  readonly tools: readonly ModelToolSchema[];
  /** Absent: none is sent (the provider's default). */
  readonly temperature?: number;
  readonly timeoutMs: number;
}

/** What came back, or why nothing did. */
export type StudioTryModelReply =
  | {
    readonly ok: true; readonly startedAt: string; readonly durationMs: number; readonly content: string;
    readonly toolCalls: ReadonlyArray<{ readonly id: string; readonly name: string; readonly arguments: Readonly<Record<string, unknown>> }>;
    readonly usage: ModelUsage | null;
    /** The service tier that served the call, else the one it asked for: a built-in price depends on it. */
    readonly serviceTier?: string;
    readonly route?: NonNullable<StudioCallTryResult["route"]>;
    /** The provider runs on this machine and bills no provider (prices/local-model.ts): the try costs $0 unless priced. */
    readonly runsHere?: boolean;
  }
  | { readonly ok: false; readonly reason: "no-provider" | "failed"; readonly message: string };

/** An app that makes the call somewhere else (the worker): the server asks it instead of calling here. */
export interface StudioTryCallApp {
  readonly tryModelCall?: (request: StudioTryModelRequest) => Promise<StudioTryModelReply>;
}

/** Where a try reads its keys from, whether the one key routes, and (for a test) the fetch the providers built here use. */
export interface StudioTryModelOptions {
  /** This process's environment when absent: under `omega dev`, the worker's, with the keys given this session. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch;
  /** Whether a futureagi:<catalogue-id> model goes through the one key: CORE_ONE_KEY_ROUTE_AVAILABLE when absent. */
  readonly oneKeyRoute?: boolean;
}

/** The longest error text a try passes on. */
const MESSAGE_LIMIT = 600;

/** A provider to call (with Studio's own words for its failures, for the one key), or why none is called. */
type Found =
  | { readonly kind: "refused"; readonly message: string }
  | {
    readonly kind: "call"; readonly provider: ModelProvider; readonly failure: ((error: unknown) => string) | undefined;
    readonly route?: NonNullable<StudioCallTryResult["route"]>;
  };

/** Makes the call with `fixture`'s app, or says why it cannot. Never throws for the provider's sake. */
export async function studioTryModel(
  fixture: StudioWorkflowFixture | undefined, request: StudioTryModelRequest, options: StudioTryModelOptions = {}
): Promise<StudioTryModelReply> {
  const env: Record<string, string | undefined> = { ...(options.env ?? hostRelayEnvironment()) };
  const hide = createExactValueRedactor(oneKeySecretValues(env));
  let found: Found | undefined;
  try {
    found = await providerOf(fixture, request.model, env, options.fetch, options.oneKeyRoute ?? CORE_ONE_KEY_ROUTE_AVAILABLE, request.timeoutMs);
  } catch (error) {
    return { ok: false, reason: "no-provider", message: messageOf(error, hide) };
  }
  if (found === undefined) {
    return { ok: false, reason: "no-provider", message: `No provider here serves ${request.model}: name a model the project provides, or a vendor:model id.` };
  }
  if (found.kind === "refused") return { ok: false, reason: "no-provider", message: found.message };
  const { provider, failure, route } = found;
  const startedAt = new Date();
  try {
    const sent: ModelRequest = {
      agent: { ...request.agent, model: request.model, ...(request.temperature === undefined ? {} : { temperature: request.temperature }) },
      messages: [...request.messages], tools: [...request.tools], modalities: request.agent.modalities ?? ["text"],
      ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
      signal: AbortSignal.timeout(request.timeoutMs)
    };
    const response = await provider.generate(sent);
    const serviceTier = modelResponseServiceTier(response) ?? modelRequestServiceTier(provider, sent);
    return {
      ok: true, startedAt: startedAt.toISOString(), durationMs: Math.max(0, Date.now() - startedAt.getTime()), content: textOf(response.content),
      toolCalls: (response.toolCalls ?? []).map((call) => ({ id: call.id, name: call.name, arguments: { ...call.arguments } })),
      usage: response.usage === undefined ? null : { ...response.usage },
      ...(serviceTier === undefined ? {} : { serviceTier }),
      ...(route === undefined ? {} : { route }),
      ...(runsOnThisMachine(provider) ? { runsHere: true } : {})
    };
  } catch (error) {
    // A provider the project's JSON entries registered for a model with no vendor credential refuses each call in
    // Studio's words (keys/one-key.ts): that is the model having no provider, not a call that failed.
    if (isStudioNoCredentialError(error)) return { ok: false, reason: "no-provider", message: messageOf(error, hide) };
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    if (timedOut) return { ok: false, reason: "failed", message: `${request.model} did not answer within ${Math.round(request.timeoutMs / 1000)} s.` };
    // Core's managed provider refuses in Core's words: Studio's code-to-words table speaks for it, nothing else of the error.
    const managedWords = managed(provider) ? oneKeyManagedFailureWords(error) : undefined;
    if (managedWords !== undefined) return { ok: false, reason: "failed", message: managedWords };
    return { ok: false, reason: "failed", message: failure === undefined ? messageOf(error, hide) : failure(error) };
  }
}

type Registry = { readonly has?: (id: string) => boolean; readonly get?: (id: string) => ModelProvider };

/**
 * The app's own provider for the id, else, while the one key routes, the gateway's for a futureagi:<catalogue-id> id
 * (one-key.ts), else core's for a `vendor:model` id (none, a refusal, when neither its vendor's credential nor, with the route
 * on, the one key is set), else none. The app's registry is its `providers`, or its runtime's: an agent entry's app is Studio's chat view of the
 * module's app (chat/chat-app.ts), which carries the module's runtime, and so its providers, but no `providers` of its own.
 */
async function providerOf(
  fixture: StudioWorkflowFixture | undefined, model: string, env: Record<string, string | undefined>, fetch: typeof globalThis.fetch | undefined,
  oneKeyRoute: boolean, timeoutMs: number
): Promise<Found | undefined> {
  const app = fixture?.app as { readonly providers?: Registry; readonly runtime?: { readonly providers?: Registry } } | undefined;
  for (const registry of [app?.providers, app?.runtime?.providers]) {
    if (typeof registry?.has === "function" && typeof registry.get === "function" && registry.has(model)) {
      const provider = registry.get(model);
      return { kind: "call", provider, failure: undefined, route: managed(provider) ? { kind: "one-key" } : { kind: "project-provider", providerId: provider.id } };
    }
  }
  const gateway = oneKeyRoute ? oneKeyTryRoute(model, env, fetch) : undefined;
  if (gateway?.kind === "catalogue") {
    // The worker has its own environment, not the server's session cache. Read one non-spending catalogue for this
    // exact key and URL before constructing a spending provider. Router ids never get even this far.
    const check = await checkStudioKey(ONE_KEY_PROVIDER, oneKeySetValue(env) ?? "", {
      env, timeoutMs: Math.min(KEY_CHECK_MS, timeoutMs), ...(fetch === undefined ? {} : { fetch })
    });
    if (check.outcome !== "ok") return { kind: "refused", message: check.why };
    if (check.catalogue === undefined) return { kind: "refused", message: ONE_KEY_MESSAGES.ONE_KEY_CATALOGUE_UNAVAILABLE };
    const admitted = oneKeyTryRoute(model, env, fetch, check.catalogue);
    if (admitted === undefined || admitted.kind === "catalogue") return { kind: "refused", message: ONE_KEY_MESSAGES.ONE_KEY_CATALOGUE_UNAVAILABLE };
    return admitted.kind === "call" ? { ...admitted, route: { kind: "one-key" } } : admitted;
  }
  if (gateway !== undefined) return gateway.kind === "call" ? { ...gateway, route: { kind: "one-key" } } : gateway;
  if (!model.includes(":")) return undefined;
  // Route off and the vendor's credential absent: no provider, rather than a keyless one whose call goes to the vendor.
  const noCredential = studioVendorCredentialRefusal(model, env, oneKeyRoute);
  if (noCredential !== undefined) return { kind: "refused", message: noCredential };
  // Route on: Core's own leg (gateway when only the one key is set and the catalogue lists the model). Route off: the direct leg.
  const routeOptions = { env, ...(oneKeyRoute ? {} : { oneKey: false as const }) };
  const provider = createProviderFromModel(model, { ...routeOptions, ...(fetch === undefined ? {} : { fetch }) });
  if (managed(provider)) return { kind: "call", provider, failure: undefined, route: { kind: "one-key" } };
  let route: NonNullable<StudioCallTryResult["route"]> | undefined;
  try {
    const described = describeModelRoute(model, routeOptions);
    let host: string | undefined;
    if (described.requestUrl !== undefined) {
      try { host = new URL(described.requestUrl).hostname || undefined; } catch { /* A bad URL omits only the host. */ }
    }
    // Allowlist display fields: never forward the full URL, requiredEnv or other description metadata.
    route = { kind: "studio-direct", vendor: described.vendor, ...(host === undefined ? {} : { host }) };
  } catch { /* Attribution is best-effort: a description failure must not prevent the selected provider's call. */ }
  return { kind: "call", provider, failure: undefined, ...(route === undefined ? {} : { route }) };
}

/** Whether the provider itself says Future AGI credits pay for it (Core's gateway provider); an inherited field does not count. */
const managed = (provider: ModelProvider): boolean => Object.hasOwn(provider, "billingSource") && provider.billingSource === "managed";

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (part !== null && typeof part === "object" && (part as { type?: unknown }).type === "text"
    ? String((part as { text?: unknown }).text ?? "") : `[${String((part as { type?: unknown })?.type ?? "part")}]`)).join("");
}

/** The error's text with the one key taken out (before it is cut, so no part of the key is left), cut to MESSAGE_LIMIT. */
function messageOf(error: unknown, hide: StudioRedactor): string {
  const text = hide(error instanceof Error ? error.message : String(error));
  return text.length > MESSAGE_LIMIT ? `${textStart(text, MESSAGE_LIMIT)}…` : text;
}
import { textStart } from "../whole-text.js";
