import { askGatewayOnce } from "./gateway-first-model.js";
import { noKeyLine } from "./ways-without-key.js";
import {
  createProviderFromModel,
  describeModelRoute,
  EchoModelProvider,
  parseModelRef,
  resolveOneKeyGateway,
  resolveVertexCredentialsPath,
  VERTEX_CREDENTIAL_ENV_KEYS,
  type ModelProvider,
} from "@omega/core";
import { OmegaProviderStore } from "../providers/provider-store.js";
import { selectPooledAccounts } from "../providers/account-pool.js";
import { quotaAccountsToTry, withQuotaAccountFallback } from "../providers/quota-failover.js";
import { resolveModelSelection } from "../providers/resolve-selection.js";
import { catalogBackedRegistry } from "../providers/catalog-registry.js";
import {
  CONNECT_VENDORS,
  VENDOR_PROFILES,
  defaultModelForVendor,
  defaultModelLimits,
  isCodexBackend,
  vendorEnvApiKey,
  vendorsByEnvKey,
} from "../connect/backend.js";
import { canonicalizeModelAlias } from "../connect/model-aliases.js";
import { isCodexSupportedModel } from "../connect/codex-models.js";
import { catalogModelIdsForVendor } from "../connect/models-dev.js";
import {
  canChatOn,
  connectStorePath,
  type ConnectCredential,
  type ConnectVendor,
} from "../connect/store.js";
import { profileConnectStore } from "./profiles.js";
import { chatProviderBackendId, chatProviderVendor } from "./provider-catalog.js";
import {
  customProvidersListing,
  declinedCustomProviders,
  declinedKeyNote,
  resolveCustomProviderBackend,
} from "./custom-providers.js";
import { createGatewayChatProvider, resolveGatewayModelId } from "./gateway-billed-cost.js";
import { gatewayCompletionsBaseUrl, loadGatewayAuth } from "../gateway-auth-store.js";
import {
  CLAUDE_CODE_BACKEND,
  CLAUDE_CODE_DEFAULT_MODEL,
  resolveClaudeCodeChatBackend,
} from "./claude-code-backend.js";
import { resolveVertexChatBackend, vertexCredentialPresent } from "./vertex-backend.js";
import { resolveVertexServiceAccount } from "../connect/vertex-service-account.js";
import type { ChatConfig } from "./config.js";
import {
  billingChangeNotice,
  defaultModelNotice,
  gatewayDefaultModelNotice,
  rememberDefaultModel,
} from "./default-model-notice.js";
import { resolveDefaultConnectBackend, resolveGatewayDefault } from "./previous-default-model.js";
import { hasOwnModelNames, vendorBillsRequests } from "../connect/own-address.js";
import type { ChatCommandIo } from "./types.js";
import { hasFlag, valueAfter } from "./utils.js";

/** The key the gateway backend sends when its endpoint comes from the environment. */
export const GATEWAY_ENV_CREDENTIAL = "OMEGA_MODEL_API_KEY";

/**
 * True when the gateway backend takes its endpoint and key from the environment (OMEGA_MODEL_BASE_URL).
 * The stored gateway login and the one-key route are then skipped, so /login cannot change the key.
 */
export function gatewayUsesEnvEndpoint(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.OMEGA_MODEL_BASE_URL?.trim());
}

export type ChatBackendResolution =
  | {
      readonly ok: true;
      readonly provider: ModelProvider;
      readonly model?: string;
      /** The backend chosen when none was named and the provider carries no route that names it. */
      readonly impliedBackend?: string;
      /** Real vendor or gateway identifier whose credentials back this resolved provider (e.g. `"gateway"`, `"mistral"`). */
      readonly resolvedCredentialVendor?: string /** The home where its saved key was looked for (key-homes.ts). */;
      readonly credentialHome?: string /** Set when `--model <provider>/<model>` named the route: a rebuild in this session names it again. */;
      readonly modelRoute?: ChatModelRoute /** `--model` named no route for a key but this sign-in: the chat is the one that `--backend <impliedBackend>` starts. */;
      readonly foundSignIn?: true;
      readonly loginMethod?: ManagedLoginMethod;
      /** Set when NO backend was requested anywhere (flag/config) and chat fell back to the offline echo provider. */
      readonly keylessFallback?: true /** `model` is one Omega chose in place of the one in the settings, which the model rules don't permit. */;
      readonly savedModelReplaced?: true /** Where the chat runs when no `--backend` says so: a provider, or `<provider>/<endpoint>` for a route that `/model` can not bind again. */;
      readonly route?: string;
    }
  | { readonly ok: false; readonly message: string };

/**
 * The one-line notice that leads every reply from the IMPLICIT keyless echo fallback, so a brand-new
 * user's first message is never silently parroted back ("Echo: hi") with no explanation. `/login`
 * dispatches on both surfaces (TUI auth overlay + line-mode auth surface). An EXPLICIT echo backend
 * (`--backend echo` or `backend: "echo"` in config) stays byte-identical — tests and harnesses
 * depend on the bare `Echo: <text>` contract.
 *
 * Used when NO vendor credential is stored or set. When one is stored (e.g. right after `omega login groq
 * --api-key` printed "Backend ready: groq"), {@link storedCredentialFallbackNotice} replaces it: echo is still
 * the default until `--backend` is passed, and "no model is connected" would contradict what login just said.
 * A vendor's API key in the environment is named the same way ({@link envKeyFallbackNotice}, audit FR-05).
 */
export function noteCanonicalSignInRoute(providerId: string, vendor: string, env: NodeJS.ProcessEnv, oauth: boolean): void {
  noteSignInRoute(providerId, oauth ? () => proxyInsteadOf(vendor as ConnectVendor, env) : undefined, vendor);
}

export const KEYLESS_FALLBACK_NOTICE =
  "Offline echo only — no AI model is connected yet. Type /login to connect one (about a minute).";

/** The implicit-fallback notice when a `vendor` credential IS stored but no `--backend` was given. */
function storedCredentialFallbackNotice(vendor: ConnectVendor): string {
  return `Using offline echo (no --backend given). Found a stored ${vendor} credential: run \`omega chat --backend ${vendor}\` to use it.`;
}

/**
 * The implicit-fallback notice when a vendor's API-key variable is set but no `--backend` was given. It names the
 * variable, never its value. Without it the reply said "No AI model is connected yet" while the setup recap had
 * just found the key (audit FR-05).
 */
export function envKeyFallbackNotice(vendor: ConnectVendor, envVarName?: string): string {
  const varName = envVarName ?? VENDOR_PROFILES[vendor].apiKeyEnv;
  return `Using offline echo (no --backend given). Found ${varName} in the environment: run \`omega chat --backend ${vendor}\` to use it.`;
}

/** The first vendor (in catalog order) whose API-key variable is set; local servers (no key needed) are skipped. */
export function firstEnvKeyVendor(
  env: NodeJS.ProcessEnv,
  leftOut?: ReadonlySet<string>,
): ConnectVendor | undefined {
  return vendorsByEnvKey(env).find(
    (vendor) =>
      VENDOR_PROFILES[vendor].keyless !== true &&
      leftOut?.has(vendor) !== true &&
      envKeyGoesFirst(vendor, env),
  );
}

/**
 * The refusal for script launches (a prompt argument or `--json`), which must not return an echo a script can mistake
 * for model output: they fail before the prompt is sent and leave this guidance on stderr.
 */
export const KEYLESS_FALLBACK_SCRIPT_NOTICE =
  "No model is connected, so this non-interactive run was not sent. Connect one with `omega setup`, then ask again. In a script: `omega login <vendor> --api-key`, then add `--backend <vendor>`." +
  noKeyLine();

/** The refusal for `--model <id>` when no backend is named or configured, so the model has nowhere to run. */
export function formatModelWithoutBackendMessage(
  model: string,
  listedBy: readonly string[] = [],
  declinedKey?: string,
): string {
  const named = backendNamedIn(model);
  if (listedBy.length > 0)
    return `--model ${model} names no backend, and none is selected. Listed by: ${listedBy.join(", ")}. Pass --backend ${wordToCopy(listedBy[0]!, "BACKEND")} --model ${wordToCopy(model, "MODEL")}.${declinedKey === undefined ? "" : ` ${declinedKeyNote(listedBy[0]!, declinedKey)}.`}`;
  const gone = goneProviderOfModel(model);
  if (gone !== undefined) return goneModelWithoutBackendMessage(model, gone);
  return named !== undefined
    ? `--model ${model} names no backend, and none is configured. Pass --backend ${named.backend} --model ${wordToCopy(named.model, "MODEL")}.`
    : `--model ${model} names no backend, and none is configured. ` +
        `Pass --model <vendor>:${wordToCopy(model, "MODEL")} (for example --model openai:gpt-6-luna), or --backend <vendor> --model ${wordToCopy(model, "MODEL")}.`;
}

/**
 * The first vendor (in catalog order) with a credential in the active profile's Connect store, or
 * `undefined`. Read-only; an unreadable store (loose permissions, bad JSON) counts as none, so the
 * notice can only ever fall back to the generic one — it never fails the start.
 */
async function firstStoredVendor(
  env: NodeJS.ProcessEnv,
  permitted?: ReadonlySet<string>,
): Promise<ConnectVendor | undefined> {
  try {
    const config = await profileConnectStore(env).load();
    return CONNECT_VENDORS.find(
      (vendor) =>
        canChatOn(vendor, config.credentials[vendor], env) && permitted?.has(vendor) !== false,
    );
  } catch {
    return undefined;
  }
}

/** The refusal for the gateway backend (`--backend gateway`, or OMEGA_CHAT_LIVE with no backend) when no endpoint is set. */
const GATEWAY_BASE_URL_MISSING =
  "The gateway backend needs an OpenAI-compatible endpoint: set OMEGA_MODEL_BASE_URL (and OMEGA_MODEL, " +
  "OMEGA_MODEL_API_KEY), or choose another backend with --backend.";

/**
 * Providers that PROXY other vendors' models rather than serving a fixed set of their own.
 *
 * For these the catalog is advisory, never a gate. OpenRouter fronts hundreds of models and adds
 * them continuously; any pinned models.dev snapshot lags reality by construction. Measured: the
 * snapshot in `~/.omega/models-dev.json` carries 353 openrouter entries and still misses live
 * `:free` variants, so a strict check rejected model ids that route perfectly well. A wrong id here
 * costs one honest upstream 404 from the proxy; a false rejection makes real models unreachable and
 * is the worse failure. Keep this list to genuine proxies — a fixed-catalog vendor belongs nowhere
 * near it, because for those the catalog check is what turns a typo into a legible error.
 */
const PASSTHROUGH_PROVIDERS: ReadonlySet<string> = new Set(["openrouter"]);

function isPassthroughProvider(providerId: string): boolean {
  return PASSTHROUGH_PROVIDERS.has(providerId.trim().toLowerCase());
}

/** The unstuck line for a `--model` / catalog miss. Shared by resolution, TUI startup, and slash copy. */
export const UNKNOWN_MODEL_FIX =
  "Fix: drop --model, type /model to pick one, or run `omega models` to see the catalog.";

/** True when a resolution/startup message is a catalog miss, not a missing credential. */
export function isUnknownModelResolutionMessage(message: string): boolean {
  return /unknown model\s|"[^"]+" for provider "|unknown model provider:/iu.test(message);
}

/**
 * The `Unknown model "…" for provider "…"` clause, when present, with a shorthand's ` (the shorthand "…" names it)`.
 * Used to lift a catalog miss out of the startup-auth-failure dump so the operator is not told to `/login` for a typo.
 */
export function extractUnknownModelLine(message: string): string | undefined {
  const match = message.match(
    /Unknown model "[^"]+" for provider "[^"]+"(?: \(the shorthand "[^"]+" names it\))?/u,
  );
  if (match !== null) {
    return match[0];
  }
  const provider = message.match(/unknown model provider:\s+\S+/iu);
  return provider?.[0];
}

export function formatUnknownModelMessage(requestedModel: string, providerId: string): string {
  return `Unknown model "${requestedModel}" for provider "${providerId}". ${UNKNOWN_MODEL_FIX}`;
}

/**
 * The one-line disclosure for the IMPLICIT Vertex house default (no backend named, a Vertex credential
 * variable set). Names the variable — never its value, which may be inline key JSON — the project that
 * is billed (GOOGLE_CLOUD_PROJECT when set, else the key's own project_id, exactly as
 * `resolveVertexChatBackend` chooses), and `--backend echo` to stay offline.
 */
function vertexHouseDefaultNotice(env: NodeJS.ProcessEnv, model: string): string {
  const sourceEnv =
    VERTEX_CREDENTIAL_ENV_KEYS.find((name) => env[name]?.trim()) ?? VERTEX_CREDENTIAL_ENV_KEYS[0];
  const key = resolveVertexServiceAccount(resolveVertexCredentialsPath(env) ?? "");
  const project =
    env.GOOGLE_CLOUD_PROJECT?.trim() || (key.ok ? key.projectId : undefined) || "unknown";
  return (
    `omega: no --backend given, so chat is using Vertex AI (${model}) because ${sourceEnv} is set; ` +
    `this bills Google Cloud project "${project}". Pass --backend echo to stay offline.`
  );
}

/** Why the Vertex credential is not used: the managed settings list other providers. */
function vertexNotAllowedNotice(env: NodeJS.ProcessEnv): string {
  const name =
    VERTEX_CREDENTIAL_ENV_KEYS.find((key) => env[key]?.trim()) ?? VERTEX_CREDENTIAL_ENV_KEYS[0];
  return `omega: ${name} is set, but the managed settings of your organization do not allow Vertex AI, so this chat does not use it.`;
}

/** Write a one-line notice to stderr (keeps `--json` stdout clean). Never throws into resolution. */
export function writeStderrNotice(line: string): void {
  try {
    process.stderr.write(`${line}\n`);
  } catch {
    // A closed stderr must not fail backend resolution.
  }
}

/** Wrap the echo provider so implicit-fallback replies lead with a one-line notice (default: not connected). */
function keylessFallbackEchoProvider(notice: string = KEYLESS_FALLBACK_NOTICE): ModelProvider {
  const inner = new EchoModelProvider();
  return {
    id: inner.id,
    supports: inner.supports,
    async generate(request) {
      const response = await inner.generate(request);
      return { ...response, content: `${notice}\n${response.content}` };
    },
  };
}

/** A chat that has no model yet: it is open, keeps what is written to it, and asks for one. */
export const withoutModel = (): Extract<ChatBackendResolution, { readonly ok: true }> => ({
  ok: true,
  provider: keylessFallbackEchoProvider(),
  keylessFallback: true,
});

/** Map OMEGA_GATEWAY_URL onto AGENTCC_BASE_URL when AGENTCC_BASE_URL is unset so one-key routing honors both. */
function withOneKeyGatewayUrl(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env["AGENTCC_BASE_URL"]?.trim()) return env;
  const gwUrl = env["OMEGA_GATEWAY_URL"]?.trim();
  if (!gwUrl) return env;
  return { ...env, AGENTCC_BASE_URL: gatewayCompletionsBaseUrl(gwUrl) };
}

/** The gateway's model for a start that names none. An interactive chat says once that it is another one than before. */
async function gatewayDefault(
  env: NodeJS.ProcessEnv,
  onNotice: ((line: string) => void) | undefined,
  build: (model: string, window?: number) => ModelProvider,
  fetchImpl?: typeof fetch,
) {
  // A person is at the chat: a sign-in of before asks the gateway once which of its models to begin with.
  if (onNotice !== undefined)
    await askGatewayOnce({
      gatewayUrl: env["OMEGA_MODEL_BASE_URL"] ?? "",
      accessToken: env["OMEGA_MODEL_API_KEY"] ?? "",
      env,
      fetchImpl,
    });
  // The prompt its list price covers, unless the person set a window in OMEGA_CONTEXT_WINDOW or, in `build`, in the config.
  const window = (model: string) => ownEnvValue(env, "OMEGA_CONTEXT_WINDOW")?.trim() ? undefined : defaultModelLimits("gateway", model).inputTokens?.value;
  let told = false; // One line is enough when the start says why it does not use the default.
  const notice = (line: string) => {
    told = true;
    (onNotice ?? writeStderrNotice)(line);
  };
  const chosen = resolveGatewayDefault(
    env,
    notice,
    (model) => build(model, window(model)),
    onNotice !== undefined,
  );
  const ofScripts = (): string =>
    resolveGatewayDefault(
      env,
      () => undefined,
      (id) => ({ id }) as unknown as ModelProvider,
    ).model;
  const line =
    onNotice === undefined ? undefined : gatewayDefaultModelNotice(chosen.model, env, ofScripts());
  if (line !== undefined && !told) onNotice!(line);
  return chosen;
}

type ChatModelStallTimeoutOptions = Readonly<
  Pick<ChatConfig, "firstByteTimeoutMs" | "streamIdleTimeoutMs">
>;

function modelStallTimeoutOptions(config: ChatConfig | undefined): ChatModelStallTimeoutOptions {
  return {
    ...(config?.firstByteTimeoutMs !== undefined
      ? { firstByteTimeoutMs: config.firstByteTimeoutMs }
      : {}),
    ...(config?.streamIdleTimeoutMs !== undefined
      ? { streamIdleTimeoutMs: config.streamIdleTimeoutMs }
      : {}),
  };
}

function tryCreateOneKeyGatewayProvider(
  modelSpec: string,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch | undefined,
  providerOptions: ChatModelStallTimeoutOptions & ModelRetryOption = {},
): ModelProvider | undefined {
  const oneKeyEnv = withOneKeyGatewayUrl(env);
  if (!resolveOneKeyGateway(oneKeyEnv).configured) return undefined;
  try {
    const provider = createProviderFromModel(modelSpec, {
      env: oneKeyEnv,
      ...providerOptions,
      ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {}),
    });
    // Core takes a key of the vendor's own before the one key. Then that key pays, and the lines and rules go by it.
    if (describeModelRoute(modelSpec, { env: oneKeyEnv }).billing !== undefined) return provider;
    const vendor = modelSpec.slice(0, modelSpec.indexOf(":"));
    return withProviderCredential(provider, {
      vendor,
      source: "env",
      authMode: "apiKey",
      place: "env",
      held: async () => true,
    });
  } catch {
    return undefined;
  }
}

/**
 * The model id a gateway launch sends for these args, or `undefined` when the launch does not route to the gateway.
 * Mirrors the gateway branches of {@link resolveChatBackend} without building a provider, so the first TUI frame
 * names the model the first turn uses: `futureagi:` one-key, signed-in auto-route, then `--backend gateway` /
 * OMEGA_CHAT_LIVE (stored auth, one-key, or OMEGA_MODEL_BASE_URL).
 */
export function resolveGatewayLaunchModel(args: readonly string[], env: NodeJS.ProcessEnv): string | undefined {
  const backend = valueAfter(args, "--backend");
  const requestedModel = valueAfter(args, "--model");
  if (backend === undefined && requestedModel !== undefined && /^futureagi:/iu.test(requestedModel.trim())
    && resolveOneKeyGateway(withOneKeyGatewayUrl(env)).configured) {
    return requestedModel.trim().slice("futureagi:".length);
  }
  if (backend === undefined) {
    const storedGateway = loadGatewayAuth(env);
    if (storedGateway !== undefined) {
      const named =
        requestedModel?.trim() || storedGateway.defaultModel || env.OMEGA_MODEL?.trim();
      return named
        ? resolveGatewayModelId({ OMEGA_MODEL: named }, requestedModel) : unnamedGatewayLaunchModel(env, gatewayCompletionsBaseUrl(storedGateway.gatewayUrl));
    }
  }
  if (chatProviderBackendId(backend) !== "gateway" && !liveGatewayRequested(env, backend)) return undefined;
  const normalizedRequestedModel = requestedModel?.trim().replace(/^futureagi:/iu, "");
  const fromEnv = env.OMEGA_MODEL?.trim();
  if (!env.OMEGA_MODEL_BASE_URL?.trim()) {
    const storedGateway = loadGatewayAuth(env);
    if (storedGateway !== undefined) {
      return resolveGatewayModelId({ OMEGA_MODEL: fromEnv || storedGateway.defaultModel }, normalizedRequestedModel);
    }
    const oneKey = resolveOneKeyGateway(withOneKeyGatewayUrl(env));
    if (oneKey.configured && oneKey.baseUrl !== undefined) {
      if (fromEnv || normalizedRequestedModel) return resolveGatewayModelId({ OMEGA_MODEL: fromEnv }, normalizedRequestedModel);
      // Unnamed: the default resolveChatBackend starts on (gatewayDefault), as the chat that this header belongs to.
      return unnamedGatewayLaunchModel(env, oneKey.baseUrl);
    }
  }
  return resolveGatewayModelId(env, normalizedRequestedModel);
}

async function resolveChatBackendRoute(
  io: ChatCommandIo,
  args: readonly string[],
  options?: {
    readonly config?: ChatConfig /** `false` passes over the saved Future AGI login. */;
    readonly gatewayLogin?: false /** Somebody typed `--model` for this start. */;
    readonly modelTyped?: boolean;
    readonly keylessScriptRefusal?: boolean /** The chat itself asks. */;
    readonly chatTurns?: boolean /** Where one-line notices go in an interactive chat (default: stderr). */;
    readonly onNotice?: (line: string) => void;
  },
): Promise<ChatBackendResolution> {
  if (io.provider !== undefined) {
    return { ok: true, provider: io.provider };
  }
  await dropRefusedEnvKeys(
    io.env ?? process.env,
    undefined,
    personAtTerminal(io, args.includes("--json")),
  );
  const stallOptions = modelStallTimeoutOptions(options?.config);
  const backend = valueAfter(args, "--backend");
  const rawRequestedModel = valueAfter(args, "--model");
  const autoModelRequested = rawRequestedModel?.trim().toLowerCase() === "auto";
  const requestedModel =
    autoModelRequested || rawRequestedModel === undefined
      ? undefined
      : modelIdAfterRepeatedBackend(
          backend,
          rawRequestedModel,
          io.env ?? process.env,
          options?.config,
        );

  // Explicit `futureagi:<catalogue-id>` model spec routes through the Future AGI one-key gateway.
  if (
    backend === undefined &&
    requestedModel !== undefined &&
    /^futureagi:/iu.test(requestedModel.trim())
  ) {
    const env = io.env ?? process.env;
    const oneKeyEnv = withOneKeyGatewayUrl(env);
    const oneKey = resolveOneKeyGateway(oneKeyEnv);
    if (oneKey.configured) {
      const localOnly = localOnlyRemoteRefusal({ env, provider: "gateway", baseUrl: oneKey.baseUrl });
      if (localOnly !== undefined) return { ok: false, message: localOnly };
      const spec = requestedModel.trim();
      const modelId = spec.slice("futureagi:".length);
      const provider = createProviderFromModel(spec, {
        env: oneKeyEnv,
        ...stallOptions,
        ...modelRetryOption(resolveExplicitMaxRetries(args, env), env, tellChatOfWaits),
        ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
      });
      return {
        ok: true,
        provider,
        model: modelId,
        impliedBackend: "gateway",
        resolvedCredentialVendor: "gateway",
        route: ONE_KEY_ROUTE,
      };
    }
  }

  // When logged in to Future AGI AI Gateway (`~/.omega/auth.json`) and no explicit `--backend`
  // flag overrode it, automatically route through the AI Gateway (including provider-prefixed
  // Gateway model ids such as `anthropic/claude-opus-4-5` or `openai/gpt-5-mini`).
  if (backend === undefined) {
    const env = io.env ?? process.env;
    const rawStoredGateway = options?.gatewayLogin === false ? undefined : loadGatewayAuth(env);
    if (rawStoredGateway !== undefined) {
      const localOnly = localOnlyRemoteRefusal({
        env,
        provider: "gateway",
        baseUrl: env.OMEGA_MODEL_BASE_URL?.trim() || gatewayCompletionsBaseUrl(rawStoredGateway.gatewayUrl),
      });
      if (localOnly !== undefined) return { ok: false, message: localOnly };
      const instead = gatewayLoginForbidden(env)
        ? await insteadOfGatewayLogin(io, args, options)
        : undefined;
      if (instead !== undefined) return instead;
      const { ensureFreshGatewayAuth } = await import("../gateway-client.js");
      const storedGateway = await ensureFreshGatewayAuth(rawStoredGateway, {
        env,
        ...(io.fetch !== undefined ? { fetchImpl: io.fetch } : {}),
      });
      const named =
        requestedModel?.trim() ||
        storedGateway.defaultModel ||
        env.OMEGA_MODEL?.trim() ||
        undefined;
      const effectiveEnv: NodeJS.ProcessEnv = {
        ...env,
        OMEGA_MODEL_BASE_URL: gatewayCompletionsBaseUrl(storedGateway.gatewayUrl),
        OMEGA_MODEL_API_KEY: storedGateway.accessToken,
        ...(named !== undefined ? { OMEGA_MODEL: named } : {}),
      };
      const model = resolveGatewayModelId(effectiveEnv, requestedModel);
      const maxRetries = resolveExplicitMaxRetries(args, env);
      const gatewayContextWindow = options?.config?.gateway?.contextWindow;
      const build = (id: string, window?: number) =>
        withProviderCredential(
          createGatewayChatProvider(effectiveEnv, id, {
            maxRetries,
            ...stallOptions,
            ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
            contextWindow: gatewayContextWindow ?? window,
            storedAuth: storedGateway,
          }),
          gatewayCredential(storedGateway, env),
        );
      return {
        ok: true,
        ...(named !== undefined
          ? { provider: build(model), model }
          : await gatewayDefault(effectiveEnv, options?.onNotice, build, io.fetch)),
        resolvedCredentialVendor: "gateway",
        route: env.OMEGA_MODEL_BASE_URL?.trim() ? "gateway/sign-in" : "gateway",
      };
    }
  }

  // CANONICAL SELECTION: `--model <provider>/[<endpoint>/]<model>` names a route outright and is
  // resolved through the registry + the multi-account credential store, so the returned provider
  // carries its resolved capabilities. A BARE `--model <id>` is untouched: it keeps resolving
  // against `--backend` exactly as it always has, which is the overwhelmingly common case.
  const canonical =
    requestedModel !== undefined
      ? await resolveCanonicalModelSelection(
          requestedModel,
          io,
          backend,
          stallOptions,
          resolveExplicitMaxRetries(args, io.env ?? process.env),
        )
      : undefined;
  const noticeBillingChange = (vendor: ConnectVendor, provider: ModelProvider): void => {
    if (options?.chatTurns !== true) return;
    const env = io.env ?? process.env;
    const credential = providerCredential(provider);
    if (credential?.authMode !== "oauth" && !vendorBillsRequests(vendor, env)) return; // the vendor bills nothing there
    const line = billingChangeNotice(vendor, credential, options.onNotice !== undefined, env);
    if (line !== undefined) writeStderrNotice(line);
  };
  const preSignInVendor = backend === undefined ? undefined : chatProviderVendor(backend);
  if (preSignInVendor !== undefined) {
    const localOnly = localOnlyRemoteRefusal({ env: io.env ?? process.env, provider: preSignInVendor });
    if (localOnly !== undefined) return { ok: false, message: localOnly };
  }
  const signIn = await typedSignIn(
    modelForSignIn(requestedModel, canonical),
    backend,
    io,
    stallOptions,
    options?.onNotice,
  );
  if (signIn !== undefined) {
    const localOnly = localOnlyRemoteRefusal({
      env: io.env ?? process.env,
      provider: signIn.impliedBackend,
    });
    if (localOnly !== undefined) return { ok: false, message: localOnly };
    noticeBillingChange(chatProviderVendor(signIn.impliedBackend)!, signIn.provider);
    return signIn;
  }
  if (canonical !== undefined) {
    const named = canonical.ok ? chatProviderVendor(canonical.resolvedCredentialVendor) : undefined;
    const signInLine = canonical.ok
      ? await keyBeforeSignInLine(
          named,
          canonical.provider,
          canonical.model!,
          io.env ?? process.env,
          options,
        )
      : undefined;
    if (signInLine !== undefined) (options?.onNotice ?? writeStderrNotice)(signInLine);
    else if (canonical.ok && named !== undefined) noticeBillingChange(named, canonical.provider);
    return canonical.ok
      ? { ...canonical, modelRoute: { named: requestedModel!, modelId: canonical.model! } }
      : canonical;
  }

  const vendor = chatProviderVendor(backend);
  if (vendor !== undefined) {
    const localOnly = localOnlyRemoteRefusal({ env: io.env ?? process.env, provider: vendor });
    if (localOnly !== undefined) return { ok: false, message: localOnly };
    const noticeDefaultModel = (used: string, authMode?: ConnectCredential["authMode"]): void => {
      const notice = defaultModelNotice({
        config: options?.config,
        vendor,
        requested: requestedModel,
        used,
        standard: defaultModelForVendor(vendor, authMode),
        interactive: options?.onNotice !== undefined,
        env: io.env ?? process.env,
      });
      if (notice !== undefined) (options?.onNotice ?? writeStderrNotice)(notice);
    };
    // W3-14 — resolve the model credential from the ACTIVE profile's isolated store. For the default
    // profile this is the base connect store (unchanged); for a named tenant it is that tenant's own
    // `connect.json`, so one profile's run can never pick up another profile's key.
    const resolution = await resolveDefaultConnectBackend(
      {
        vendor,
        store: profileConnectStore(io.env ?? process.env),
        ...(requestedModel !== undefined ? { model: requestedModel } : {}),
        ...(io.env !== undefined ? { env: io.env } : {}),
        totalTimeoutMs: clientModelTotalTimeoutMs(undefined, io.env ?? process.env),
        ...stallOptions,
        onKeyInsteadOfSignIn: options?.onNotice ?? writeStderrNotice,
      },
      options?.onNotice ?? writeStderrNotice,
      savedModelOf(requestedModel, options, io),
    );
    if (resolution.ok && requestedModel !== undefined) {
      // A bare `--model <id>` typo silently ran on the provider's default model — refuse legibly
      // when the catalog knows this provider's model set (unknown-provider catalogs skip: a custom
      // or self-hosted endpoint can serve names we have never heard of). Checks the id Connect runs, a
      // shorthand resolved (`fable` is claude-fable-5-1), bare or prefixed (`openai/gpt-5-nano`).
      const backed = await catalogBackedRegistry({ env: io.env ?? process.env });
      const registry = backed.registry;
      const providerId = registry.providerId(vendor);
      const registryIds = providerId !== undefined ? registry.listModelIds(providerId) : [];
      // The registry alone is builtin-only on a fresh install (no models.dev cache yet), which for
      // openai is 13 ids. When the registry knows the provider, also accept every id `omega models`
      // lists from the bundled snapshot. A provider the registry knows nothing about stays unvalidated.
      const known =
        registryIds.length > 0
          ? [...registryIds, ...catalogModelIdsForVendor(vendor)]
          : registryIds;
      // The ChatGPT-account Codex backend serves slugs models.dev never lists (`gpt-6-luna`), so
      // on that backend its own model list decides, not the catalog.
      const codexModel =
        isCodexBackend(vendor, resolution.authMode) &&
        isCodexSupportedModel(resolution.model, io.env ?? process.env);
      // Only a fetched catalog may refuse: with no cache the registry is the small builtin list, which
      // is not the vendor's model set, and gating on it refused models the vendor still serves
      // (gpt-4o-mini, gemini-2.5-flash).
      if (
        !codexModel &&
        backed.source === "catalog" &&
        known.length > 0 &&
        !isPassthroughProvider(providerId ?? vendor) &&
        (isCodexBackend(vendor, resolution.authMode) ||
          !hasOwnModelNames(vendor, io.env ?? process.env)) &&
        !known.some((id) => id === resolution.model || id.endsWith(`/${resolution.model}`))
      ) {
        return {
          ok: false,
          message: catalogMissMessage(requestedModel, resolution.model, providerId ?? vendor),
        };
      }
    }
    if (!resolution.ok) {
      // One-key gateway fallback (AGENTCC_API_KEY): when the vendor has no credential of its own,
      // build the provider via @omega/core's one-key gateway route (exact SDK parity).
      const env = io.env ?? process.env;
      const effectiveModel = canonicalizeModelAlias(
        vendor,
        requestedModel ??
          (env[VENDOR_PROFILES[vendor].modelEnv]?.trim() || defaultModelForVendor(vendor)),
      );
      const oneKeyProvider = tryCreateOneKeyGatewayProvider(
        `${vendor}:${effectiveModel}`,
        env,
        io.fetch,
        {
          ...stallOptions,
          ...modelRetryOption(resolveExplicitMaxRetries(args, env), env, tellChatOfWaits),
        },
      );
      if (oneKeyProvider !== undefined) {
        noticeDefaultModel(effectiveModel);
        return {
          ok: true,
          provider: oneKeyProvider,
          model: effectiveModel,
          resolvedCredentialVendor: vendor,
          credentialHome: keyHomes(env).own,
          route: ONE_KEY_ROUTE,
        };
      }
      return { ok: false, message: resolution.reason };
    }
    noticeDefaultModel(resolution.model, resolution.authMode);
    noticeBillingChange(vendor, resolution.provider);
    return {
      ok: true,
      provider: resolution.provider,
      model: resolution.model,
      resolvedCredentialVendor: vendor,
      credentialHome: keyHomes(io.env ?? process.env).own,
    };
  }

  // THE HOUSE MODEL IS THE DEFAULT WHEN ITS CREDENTIAL IS SITTING RIGHT THERE.
  //
  // Measured on a cold start with a valid service account and nothing else configured: Omega answered
  // "can't chat yet: no working openai sign-in or API key was found. Fix: run `omega setup`" — telling a
  // new user to go configure a DIFFERENT vendor while the credential for this deployment's own model was
  // already in the environment. Omega is a Gemini house; vertex is a first-class chat backend now; and a
  // present, readable service account is the least ambiguous signal of intent there is.
  //
  // Deliberately narrow. It applies ONLY when nobody named a backend — an explicit `--backend`, a stored
  // `chat.config.json` backend (which reaches here as an argument), or a canonical `--model provider/...`
  // all still win outright. So this changes what happens when the product would otherwise have failed,
  // and nothing else.
  //
  // It is never SILENT: the route bills the operator's Google Cloud project, and GOOGLE_APPLICATION_CREDENTIALS
  // is often set globally for unrelated tools. So a one-line notice goes to stderr naming the credential
  // variable, the billed project, and `--backend echo` as the offline escape hatch (see vertexHouseDefaultNotice).
  const vertexSetUp =
    backend === undefined &&
    vertexCredentialPresent(io.env ?? process.env) &&
    backendNamedIn(requestedModel ?? "") === undefined;
  const houseFallback =
    vertexSetUp &&
    vertexPermitted(io.env ?? process.env) &&
    localOnlyRemoteRefusal({ env: io.env ?? process.env, provider: "vertex" }) === undefined;
  if (vertexSetUp && !houseFallback)
    (options?.onNotice ?? writeStderrNotice)(vertexNotAllowedNotice(io.env ?? process.env));
  if (houseFallback) {
    const resolution = await resolveVertexChatBackend({
      env: io.env ?? process.env,
      totalTimeoutMs: clientModelTotalTimeoutMs(undefined, io.env ?? process.env),
      ...stallOptions,
      ...(requestedModel !== undefined ? { model: requestedModel } : {}),
      ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
    });
    // A credential that is present but unreadable falls THROUGH to the ordinary path rather than failing
    // the start: the operator gets the normal remediation for whatever they actually configured.
    if (resolution.ok) {
      writeStderrNotice(vertexHouseDefaultNotice(io.env ?? process.env, resolution.model));
      sayTokenLine(resolution.tokenLine, io.env ?? process.env, options?.onNotice);
      return {
        ok: true,
        provider: resolution.provider,
        model: resolution.model,
        impliedBackend: "vertex",
        resolvedCredentialVendor: "vertex",
        credentialHome: keyHomeOf("vertex", keyHomes(io.env ?? process.env)),
        route: "vertex",
      };
    }
  }

  const backendId = chatProviderBackendId(backend);
  if (backendId === "gateway" || liveGatewayRequested(io.env, backend)) {
    const gatewayEnv = io.env ?? process.env;
    const envEndpoint = gatewayUsesEnvEndpoint(gatewayEnv);
    const rawStoredGateway = !envEndpoint ? loadGatewayAuth(gatewayEnv) : undefined;
    const storedGateway =
      rawStoredGateway !== undefined
        ? await (await import("../gateway-client.js")).ensureFreshGatewayAuth(rawStoredGateway, {
            env: gatewayEnv,
            ...(io.fetch !== undefined ? { fetchImpl: io.fetch } : {}),
          })
        : undefined;
    const oneKeyEnv = withOneKeyGatewayUrl(gatewayEnv);
    const oneKey = !envEndpoint && storedGateway === undefined
      ? resolveOneKeyGateway(oneKeyEnv)
      : undefined;
    const effectiveGatewayBaseUrl = envEndpoint
      ? gatewayEnv.OMEGA_MODEL_BASE_URL?.trim()
      : storedGateway !== undefined
        ? gatewayCompletionsBaseUrl(storedGateway.gatewayUrl)
        : oneKey?.configured
          ? oneKey.baseUrl
          : undefined;
    const localOnly = localOnlyRemoteRefusal({
      env: gatewayEnv,
      provider: "gateway",
      ...(effectiveGatewayBaseUrl !== undefined ? { baseUrl: effectiveGatewayBaseUrl } : {}),
    });
    if (localOnly !== undefined) return { ok: false, message: localOnly };
    if (!envEndpoint && storedGateway === undefined && !oneKey?.configured) {
      return { ok: false, message: GATEWAY_BASE_URL_MISSING };
    }
    const normalizedRequestedModel = requestedModel?.trim().replace(/^futureagi:/iu, "");
    const effectiveEnv: NodeJS.ProcessEnv =
      storedGateway !== undefined
        ? {
            ...gatewayEnv,
            OMEGA_MODEL_BASE_URL: gatewayCompletionsBaseUrl(storedGateway.gatewayUrl),
            OMEGA_MODEL_API_KEY: storedGateway.accessToken,
            ...(storedGateway.defaultModel !== undefined && !gatewayEnv.OMEGA_MODEL?.trim()
              ? { OMEGA_MODEL: storedGateway.defaultModel }
              : {}),
          }
        : oneKey?.configured && oneKey.baseUrl !== undefined
          ? {
              ...gatewayEnv,
              OMEGA_MODEL_BASE_URL: oneKey.baseUrl,
              OMEGA_MODEL_API_KEY: gatewayEnv["AGENTCC_API_KEY"]!.trim(),
            }
          : gatewayEnv;
    // `--model` and OMEGA_MODEL go through the one resolver, so both send the same id, and the header shows it.
    const model = resolveGatewayModelId(effectiveEnv, normalizedRequestedModel);
    const maxRetries = resolveExplicitMaxRetries(args, io.env ?? process.env);
    const gatewayContextWindow = options?.config?.gateway?.contextWindow;
    const build = (id: string, window?: number) =>
      withProviderCredential(
        createGatewayChatProvider(effectiveEnv, id, {
          maxRetries,
          ...stallOptions,
          ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
          contextWindow: gatewayContextWindow ?? window,
          ...(storedGateway !== undefined ? { storedAuth: storedGateway } : {}),
        }),
        gatewayCredential(storedGateway, gatewayEnv),
      );
    const unnamed =
      oneKey?.configured === true && !effectiveEnv.OMEGA_MODEL?.trim() && !normalizedRequestedModel;
    return {
      ok: true,
      ...(unnamed
        ? await gatewayDefault(effectiveEnv, options?.onNotice, build, io.fetch)
        : { provider: build(model), model }),
      resolvedCredentialVendor: "gateway",
      route: oneKey?.configured ? ONE_KEY_ROUTE : "gateway",
    }; // priced at what the gateway billed, not by name
  }
  if (backendId === "vertex") {
    const localOnly = localOnlyRemoteRefusal({ env: io.env ?? process.env, provider: "vertex" });
    if (localOnly !== undefined) return { ok: false, message: localOnly };
    const resolution = await resolveVertexChatBackend({
      env: io.env ?? process.env,
      totalTimeoutMs: clientModelTotalTimeoutMs(undefined, io.env ?? process.env),
      ...stallOptions,
      ...(requestedModel !== undefined ? { model: requestedModel } : {}),
      ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
    });
    if (resolution.ok) sayTokenLine(resolution.tokenLine, io.env ?? process.env, options?.onNotice);
    return resolution.ok
      ? {
          ok: true,
          provider: resolution.provider,
          model: resolution.model,
          credentialHome: keyHomeOf("vertex", keyHomes(io.env ?? process.env)),
        }
      : { ok: false, message: resolution.reason };
  }
  if (backendId === CLAUDE_CODE_BACKEND) {
    const env = io.env ?? process.env;
    const localOnly = localOnlyRemoteRefusal({ env, provider: CLAUDE_CODE_BACKEND });
    if (localOnly !== undefined) return { ok: false, message: localOnly };
    const poolStore = new OmegaProviderStore({ env });
    // Claude Code profiles contain no Omega secret; each profile is an isolated local subscription.
    // If the pool is unavailable or empty, preserve the ambient single-profile behavior.
    try {
      const view = await poolStore.list();
      const profiles = view.accounts.filter(
        (account) =>
          account.providerId === CLAUDE_CODE_BACKEND &&
          typeof account.meta?.claudeConfigDir === "string" &&
          account.meta.claudeConfigDir.length > 0,
      );
      if (profiles.length > 0) {
        const strategy =
          view.strategies[CLAUDE_CODE_BACKEND] ?? view.strategies.default ?? "fill_first";
        const healthy = selectPooledAccounts(profiles, strategy);
        const healthyIds = new Set(healthy.map((account) => account.id));
        const cooling = quotaAccountsToTry(profiles).filter(
          (account) => !healthyIds.has(account.id),
        );
        const ordered = [...healthy, ...cooling];
        const candidates: Array<{
          readonly account: (typeof ordered)[number];
          readonly provider: ModelProvider;
        }> = [];
        for (const account of ordered) {
          const profile = account.meta?.claudeConfigDir;
          if (profile === undefined) continue;
          const resolved = await resolveClaudeCodeChatBackend({
            env,
            configDir: profile,
            cwd: io.workspace ?? process.cwd(),
            totalTimeoutMs: clientModelTotalTimeoutMs(undefined, env),
            ...(requestedModel !== undefined
              ? { model: requestedModel, savedModel: options?.config?.model === requestedModel }
              : {}),
          });
          if (resolved.ok) candidates.push({ account, provider: resolved.provider });
        }
        if (candidates.length > 0) {
          const provider = withQuotaAccountFallback({
            candidates,
            markExhausted: async (accountId, until) => {
              await poolStore.markQuotaExhausted(accountId, until);
            },
          });
          return { ok: true, provider, model: requestedModel ?? CLAUDE_CODE_DEFAULT_MODEL };
        }
      }
    } catch {
      // A malformed/unreadable pool must not make the ambient Claude Code route unusable.
    }
    const resolution = await resolveClaudeCodeChatBackend({
      env,
      cwd: io.workspace ?? process.cwd(),
      totalTimeoutMs: clientModelTotalTimeoutMs(undefined, env),
      // The settings' model comes as `--model` too. Nobody typed that one, so model rules can replace it.
      ...(requestedModel !== undefined
        ? { model: requestedModel, savedModel: options?.config?.model === requestedModel }
        : {}),
    });
    if (resolution.ok && resolution.notice !== undefined)
      (options?.onNotice ?? writeStderrNotice)(resolution.notice);
    return resolution.ok
      ? {
          ok: true,
          provider: resolution.provider,
          model: resolution.model,
          ...(resolution.notice !== undefined ? { savedModelReplaced: true } : {}),
        }
      : { ok: false, message: resolution.reason };
  }
  if (backendId === "echo") {
    // `backend` is only undefined when neither the CLI flag nor project config named a backend —
    // the silent keyless fallback. A bare echo model alias is also an explicit offline choice.
    const explicitEchoModel =
      requestedModel !== undefined && chatProviderBackendId(requestedModel, "") === "echo";
    if (backend === undefined && !explicitEchoModel) {
      if (autoModelRequested) {
        const own = await personAutoChoice(io.env ?? process.env);
        const refusal = await noneAllowed(io.env ?? process.env, own);
        if (refusal !== undefined) return { ok: false, message: refusal };
        const autoVendor = await autoStartVendor(
          io.env ?? process.env,
          own,
          options?.onNotice ?? writeStderrNotice,
        );
        if (autoVendor !== undefined) {
          const localOnly = localOnlyRemoteRefusal({
            env: io.env ?? process.env,
            provider: autoVendor,
          });
          if (localOnly !== undefined) return { ok: false, message: localOnly };
          const autoResolution = await resolveDefaultConnectBackend(
            {
              vendor: autoVendor,
              store: profileConnectStore(io.env ?? process.env),
              ...(io.env !== undefined ? { env: io.env } : {}),
              totalTimeoutMs: clientModelTotalTimeoutMs(undefined, io.env ?? process.env),
              ...stallOptions,
              onKeyInsteadOfSignIn: options?.onNotice ?? writeStderrNotice,
            },
            options?.onNotice ?? writeStderrNotice,
          );
          if (autoResolution.ok) {
            noticeBillingChange(autoVendor, autoResolution.provider);
            return {
              ok: true,
              provider: autoResolution.provider,
              model: autoResolution.model,
              resolvedCredentialVendor: autoVendor,
              credentialHome: keyHomes(io.env ?? process.env).own,
              route: autoVendor,
            };
          }
          return {
            ok: false,
            message: `--model auto could not use configured vendor "${autoVendor}": ${autoResolution.reason}`,
          };
        }
        // Only a key that the person said no to is there: their chat goes on below as without `--model auto`, with no model, and leads into setup.
        if (own.refused.size === 0 || !personAtTerminal(io, hasFlag(args, "--json"))) {
          return {
            ok: false,
            message: own.refused.size > 0 ? AUTO_MODEL_REFUSED_KEYS : AUTO_MODEL_NOTHING_CONNECTED,
          };
        }
      }
      // A model the operator NAMED never runs on echo: with no backend to send it to, `--model gpt-4o-mini`
      // answered "Echo: …" and exited 0, so a script could not tell it had not reached a model.
      if (requestedModel !== undefined && chatProviderBackendId(requestedModel, "") !== "echo") {
        const declined = declinedCustomProviders(
            declinedEnvKeys(io.env ?? process.env),
            io.env ?? process.env,
          ),
          listing = [...customProvidersListing(requestedModel, io.env ?? process.env)].sort(
            (one, other) => Number(declined.has(one)) - Number(declined.has(other)),
          );
        if (listing.length > 0)
          return {
            ok: false,
            message: formatModelWithoutBackendMessage(
              requestedModel,
              listing,
              declined.get(listing[0]!),
            ),
          };
        return { ok: false, message: formatModelWithoutBackendMessage(requestedModel) };
      }
      const stored = await firstStoredVendor(io.env ?? process.env);
      const envKey = stored === undefined ? firstEnvKeyVendor(io.env ?? process.env) : undefined;
      const envKeyVar =
        envKey !== undefined ? vendorEnvApiKey(envKey, io.env ?? process.env)?.envVar : undefined;
      const refusal = keylessScriptRefusal(
        io,
        args,
        options?.keylessScriptRefusal,
        requestedModel,
        stored ?? envKey,
      );
      if (refusal !== undefined) return { ok: false, message: refusal };
      const notice =
        stored !== undefined
          ? storedCredentialFallbackNotice(stored)
          : envKey !== undefined
            ? envKeyFallbackNotice(envKey, envKeyVar)
            : KEYLESS_FALLBACK_NOTICE;
      return { ok: true, provider: keylessFallbackEchoProvider(notice), keylessFallback: true };
    }
    return { ok: true, provider: new EchoModelProvider() };
  }

  const customEnv = io.env ?? process.env;
  const customDefinition = loadCustomProviders(customEnv).find(
    (added) => added.id.toLowerCase() === backendId.toLowerCase(),
  );
  if (customDefinition !== undefined) {
    const localOnly = localOnlyRemoteRefusal({
      env: customEnv,
      provider: customDefinition.id,
      baseUrl: customDefinition.baseUrl,
    });
    if (localOnly !== undefined) return { ok: false, message: localOnly };
  } else if (backendId === "bedrock") {
    const localOnly = localOnlyRemoteRefusal({ env: customEnv, provider: "bedrock" });
    if (localOnly !== undefined) return { ok: false, message: localOnly };
  }

  const custom = await resolveCustomProviderBackend({
    vendor: backendId,
    ...(requestedModel !== undefined ? { model: requestedModel } : {}),
    ...(io.env !== undefined ? { env: io.env } : {}),
    totalTimeoutMs: clientModelTotalTimeoutMs(undefined, io.env ?? process.env),
    ...stallOptions,
    ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
  });
  if (custom.ok)
    return {
      ok: true,
      provider: custom.provider,
      model: custom.model,
      resolvedCredentialVendor: backendId,
    };
  // Bedrock is @omega/core's own route (chat/bedrock-backend.ts); a custom provider named bedrock wins above.
  // No `model`: the provider registers as `bedrock:<id>`, so a caller that names the agent's model takes `provider.id`.
  const bedrock = builtInBedrock({
    backend: backendId,
    refusal: custom.reason,
    model: requestedModel,
    env: io.env ?? process.env,
    maxRetries: resolveExplicitMaxRetries(args, io.env ?? process.env),
    chatTurns: options?.chatTurns === true,
    ...stallOptions,
    fetch: io.fetch,
    warn: (line) => (io.stderr ?? process.stderr).write(line),
  });
  if (bedrock !== undefined) {
    return "provider" in bedrock
      ? { ok: true, provider: bedrock.provider }
      : { ok: false, message: bedrock.reason };
  }
  return { ok: false, message: custom.reason };
}

/**
 * Resolve `--model <provider>/[<endpoint>/]<model>` through the registry and the local
 * multi-account credential store.
 *
 * Returns `undefined` — not a failure — when the string is a bare model id, so the caller falls
 * through to today's `--backend`-driven path with byte-identical behaviour. A string that DOES name
 * a provider but cannot be satisfied returns a legible failure rather than silently running on
 * something the user did not choose.
 */
export async function resolveCanonicalModelSelection(
  requestedModel: string,
  io: ChatCommandIo,
  backend: string | undefined,
  stallOptions: ChatModelStallTimeoutOptions,
  maxRetries: number | undefined,
  keyHome?: string,
): Promise<ChatBackendResolution | undefined> {
  const env = io.env ?? process.env;
  // Catalog-backed when a models.dev cache exists, builtin-only otherwise. Never blocks on network.
  const registry = (await catalogBackedRegistry({ env })).registry;
  const parsed = parseModelRef(requestedModel, {
    providerIds: (candidate) => registry.providerId(candidate),
    endpointIds: (providerId) => registry.endpointIds(providerId),
  });
  if (parsed.kind === "bare") {
    return undefined;
  }
  if (parsed.kind === "error") {
    return { ok: false, message: parsed.message };
  }
  // AN EXPLICIT `--backend` IS THE ONLY VENDOR WE MAY CONTACT.
  //
  // Measured before this guard existed: `--backend deepseek --model anthropic/claude-3-5-sonnet-20241022`
  // sent the prompt to api.anthropic.com, and `--backend openrouter --model openai/gpt-4o-mini` demanded
  // an OpenAI key. The canonical parser claimed the route from a slash in the MODEL string and silently
  // discarded the backend the operator actually named. That is a data-routing defect: `--backend` says
  // where the user's text is allowed to go, so substituting a different vendor breaks a promise the flag
  // makes, and the operator is never told.
  //
  // When the backend and the model's vendor prefix disagree, fall THROUGH to the `--backend` path with
  // the full model string intact. That is exactly right for passthrough providers, whose model ids are
  // natively `vendor/model` (`openrouter` + `openai/gpt-4o-mini` is a real, valid OpenRouter route), and
  // it turns the deepseek/anthropic case into an honest model-not-found FROM DEEPSEEK instead of a live
  // call to a vendor nobody selected. With no `--backend`, canonical resolution is untouched.
  if (parsed.kind === "ref" && backend !== undefined) {
    const requestedVendor = chatProviderVendor(backend) ?? backend;
    const backendProviderId =
      registry.providerId(requestedVendor.toLowerCase()) ?? requestedVendor.toLowerCase();
    if (backendProviderId !== parsed.ref.providerId) {
      return undefined;
    }
  }
  const customDef =
    chatProviderVendor(parsed.ref.providerId) === undefined &&
    parsed.ref.providerId !== "vertex" &&
    parsed.ref.providerId !== "bedrock"
      ? loadCustomProviders(env).find(
          (added) => added.id.toLowerCase() === parsed.ref.providerId.toLowerCase(),
        )
      : undefined;
  const localOnly = localOnlyRemoteRefusal({
    env,
    provider: parsed.ref.providerId,
    ...(customDef?.baseUrl !== undefined ? { baseUrl: customDef.baseUrl } : {}),
  });
  if (localOnly !== undefined) {
    return { ok: false, message: localOnly };
  }
  const homes = keyHomes(env),
    credentialHome = env.OMEGA_PROVIDERS_FILE?.trim()
      ? homes.base
      : (keyHome ?? keyHomeOf(parsed.ref.providerId, homes));
  const home = env.OMEGA_PROVIDERS_FILE?.trim() ? {} : { dir: credentialHome },
    accounts = new OmegaProviderStore({ env, ...home });
  const resolution = await resolveModelSelection({
    selection: { ref: asProviderSpells(withWholeModelId(parsed.ref, registry), env, registry) },
    registry,
    allowDeprecated: true, // the person named it, and its provider may still serve it
    store: accounts,
    signIn: async (account, material) =>
      await accountSignIn(
        account,
        material,
        { accounts, connect: new OmegaConnectStore({ env, ...home }) },
        { env, ...(io.fetch !== undefined ? { fetch: io.fetch } : {}) },
      ),
    env,
    ...stallOptions,
    ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
  });
  if (!resolution.ok) {
    const oneKeyProvider =
      resolution.code === "endpoint_not_configured"
        ? undefined
        : tryCreateOneKeyGatewayProvider(
            `${parsed.ref.providerId}:${parsed.ref.modelId}`,
            env,
            io.fetch,
            { ...stallOptions, ...modelRetryOption(maxRetries, env, tellChatOfWaits) },
          );
    if (oneKeyProvider !== undefined) {
      return {
        ok: true,
        provider: oneKeyProvider,
        model: parsed.ref.modelId,
        impliedBackend: parsed.ref.providerId,
        resolvedCredentialVendor: parsed.ref.providerId,
        credentialHome,
        loginMethod: "gateway",
        route: ONE_KEY_ROUTE,
      };
    }
    return { ok: false, message: `${resolution.code}: ${resolution.message}` };
  }
  // Canonical model resolution builds the provider directly, so register the same proxy way-out as the normal backend path.
  noteCanonicalSignInRoute(resolution.provider.id, parsed.ref.providerId, env, resolution.account?.authMethod === "oauth");
  return {
    ok: true,
    provider: resolution.provider,
    model: resolution.route.ref.modelId,
    resolvedCredentialVendor: parsed.ref.providerId,
    credentialHome,
    ...(backend === undefined ? { route: canonicalRoute(parsed.ref) } : {}),
    loginMethod:
      resolution.credentialSource === "keyless"
        ? "custom"
        : resolution.account?.authMethod.includes("oauth") === true
          ? "oauth-browser"
          : "api-key",
  };
}

function liveGatewayRequested(
  env: NodeJS.ProcessEnv | undefined,
  backend: string | undefined,
): boolean {
  if (backend?.trim()) {
    return false;
  }
  return Boolean(env?.OMEGA_CHAT_LIVE ?? process.env.OMEGA_CHAT_LIVE);
}

/**
 * True for the gateway's refusal: OMEGA_CHAT_LIVE (or `--backend gateway`) chose it and OMEGA_MODEL_BASE_URL is unset.
 * A start that fails with it names the gateway, never the echo placeholder that stands in while nothing resolved.
 */
export function isGatewayEndpointMissing(message: string): boolean {
  return message === GATEWAY_BASE_URL_MISSING;
}

/**
 * The `--model` catalog refusal. A name the shorthand table does not list is refused as typed, with
 * {@link formatUnknownModelMessage}. A shorthand is checked as the id it names, so its refusal names that id and
 * the shorthand typed (`--backend anthropic --model fable` with a catalog that lacks claude-fable-5-1).
 */
function catalogMissMessage(typed: string, checked: string, providerId: string): string {
  return checked === typed
    ? formatUnknownModelMessage(typed, providerId)
    : `Unknown model "${checked}" for provider "${providerId}" (the shorthand "${typed}" names it). ${UNKNOWN_MODEL_FIX}`;
}

/**
 * The refusal for an implicit echo on a script launch, or `undefined` to keep the labelled echo. A prompt argument
 * (one-shot) and `--json` output are read by scripts, so an echo there must never pass for model output. `refuse` is
 * set only by the line-mode chat entry (`resolveChatCommandStartup`); the TUI and other commands never set it. Piped
 * input without `--json` keeps the labelled echo so keyless slash commands still run. Explicit `--backend echo` and
 * `--model echo` stay deliberate offline requests.
 */
function keylessScriptRefusal(
  io: ChatCommandIo,
  args: readonly string[],
  refuse: boolean | undefined,
  requestedModel: string | undefined,
  configuredVendor: ConnectVendor | undefined,
): string | undefined {
  if (refuse !== true || requestedModel !== undefined) return undefined;
  if (io.oneShot !== true && !hasFlag(args, "--json")) return undefined;
  return configuredVendor === undefined
    ? KEYLESS_FALLBACK_SCRIPT_NOTICE
    : `No backend was selected, so this non-interactive run was not sent. Run \`omega chat --backend ${configuredVendor}\` to use the configured credential.`;
}

/** True for the implicit-echo refusal used by one-shot and JSON launches. */
export function isKeylessFallbackRefusal(message: string): boolean {
  return (
    message.startsWith("No model is connected, so this non-interactive run was not sent.") ||
    message.startsWith("No backend was selected, so this non-interactive run was not sent.")
  );
}

/** `--backend openrouter --model openrouter:openrouter/free`: the model without the backend's name before the colon. */
function modelIdAfterRepeatedBackend(
  backend: string | undefined,
  typed: string,
  env: NodeJS.ProcessEnv,
  saved?: ChatConfig,
): string {
  const own =
    backend === undefined || chatProviderVendor(backend) !== undefined
      ? undefined
      : idAfterOwnProvider(backend, typed.trim(), env, saved);
  if (own !== undefined) return own;
  return /^[^/]*:/u.test(typed) ? (modelIdTypedForBackend(backend, typed) ?? typed) : typed;
}

/** The refusal when the list of allowed providers names none of those that are set up. Any other rule refuses later and names itself. */
async function noneAllowed(
  env: NodeJS.ProcessEnv,
  own: PersonAutoChoice,
): Promise<string | undefined> {
  const { settings, sourcePath } = loadManagedSettings(env);
  const list = settings.auth?.allowedProviders;
  if (list === undefined) return undefined;
  const keys = CONNECT_VENDORS.filter(
    (vendor) => !own.refused.has(vendor) && vendorEnvApiKey(vendor, env) !== undefined,
  );
  const setUp = [
    ...(await storedChatVendors(env)).keys(),
    ...own.saved.keys(),
    ...keys,
    ...(vertexCredentialPresent(env) ? ["vertex"] : []),
  ];
  if (setUp.length === 0 || setUp.some((vendor) => providerListed(env, vendor))) return undefined;
  const provider = setUp.find((vendor) => providerAtSetAddress(env, vendor) === "gateway");
  return noAllowedProviderMessage(
    list,
    provider === undefined ? undefined : { provider, file: sourcePath ?? "the managed settings" },
  );
}

// Imported last (imports are hoisted) so the line numbers above stay put.
import { noAllowedProviderMessage } from "./allowed-providers.js";
import { providerAtSetAddress } from "./managed-settings.js";
import { clientModelTotalTimeoutMs } from "../model-total-timeout.js";
import {
  modelIdAsProviderSpells,
  modelIdTypedForBackend,
  withWholeModelId,
  type KnownModelIds,
} from "../providers/typed-model-id.js";
import {
  modelRetryOption,
  resolveExplicitMaxRetries,
  type ModelRetryOption,
} from "./retry-policy.js";
import { tellChatOfWaits } from "./inner-waits.js";
import { bedrockModelNamed, builtInBedrock } from "./bedrock-backend.js";
import {
  dropRefusedEnvKeys,
  personAtTerminal,
  personAutoChoice,
  personChatChoice,
  storedChatVendors,
  type PersonAutoChoice,
} from "./unnamed-model.js";
import { declinedEnvKeys } from "./chat-model-memory.js";
import { keyHomeOf, keyHomes } from "./key-homes.js";
import { gatewayCredential } from "./gateway-billed-cost.js";
import { noteSignInRoute } from "../connect/proxy-discover.js"; import { proxyInsteadOf } from "../connect/reuse-sync.js";
import { providerCredential, withProviderCredential } from "../connect/provider-credential.js";
import { loadManagedSettings, type ManagedLoginMethod } from "./managed-settings.js";
import {
  gatewayLoginForbidden,
  passedOverLoginLine,
  providerListed,
  signInAllowedCandidates,
  signInRuleRefusal,
  vertexPermitted,
  withPermittedOrg,
} from "../sign-in-policy.js";

/** A route that `--model <provider>/<model>` named: the text as typed, and the model's own id in it. */
export interface ChatModelRoute {
  readonly named: string;
  readonly modelId: string;
}

/**
 * The model text to look for a ChatGPT sign-in with: as typed when no key was found for it, and for `openai/codex/<model>`, which
 * names the sign-in, so that the one code that renews it and saves it with its account does so.
 */
function modelForSignIn(
  named: string | undefined,
  resolved: ChatBackendResolution | undefined,
): string | undefined {
  if (resolved?.ok === true)
    return resolved.provider.route?.endpointId === "codex" ? `openai/${resolved.model}` : undefined;
  return resolved?.message.startsWith("no_credential:") === false ? undefined : named;
}

/** See typed-sign-in.ts. A `--backend` that names another provider is the only one the text may go to. */
async function typedSignIn(
  named: string | undefined,
  backend: string | undefined,
  io: ChatCommandIo,
  timeouts: ChatModelStallTimeoutOptions,
  onNotice: ((line: string) => void) | undefined,
): ReturnType<typeof resolveTypedSignIn> {
  const env = io.env ?? process.env;
  return await resolveTypedSignIn(
    named,
    backend,
    {
      env,
      ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
      totalTimeoutMs: clientModelTotalTimeoutMs(undefined, env),
      ...timeouts,
    },
    onNotice ?? writeStderrNotice,
  );
}
import { keyBeforeSignInLine, resolveTypedSignIn } from "./typed-sign-in.js";
import { accountSignIn } from "../connect/backend.js";
import { OmegaConnectStore } from "../connect/store.js";

/** The backend a typed `bedrock/<id>` or `vertex/<id>` means, and its model. Only `--backend` starts these two. */
export function backendNamedIn(
  model: string,
): { readonly backend: string; readonly model: string } | undefined {
  const bedrock = bedrockModelNamed(model),
    vertex = /^vertex\/(\S+)$/iu.exec(model)?.[1];
  if (bedrock !== undefined) return { backend: "bedrock", model: bedrock };
  return vertex !== undefined ? { backend: "vertex", model: vertex } : undefined;
}

/**
 * Where `--model auto` starts: at the first saved provider, else at the first key variable the person did not say no to (`own`).
 * Under the company's sign-in rules at the first one they permit. Then a key variable can come in although something is saved,
 * which `say` tells. When the rules permit nothing that is there, the usual choice stands and its refusal names the rule.
 */
async function autoStartVendor(
  env: NodeJS.ProcessEnv,
  own: PersonAutoChoice,
  say: (line: string) => void,
): Promise<ConnectVendor | undefined> {
  const added = (allowed?: ReadonlySet<string>) =>
    CONNECT_VENDORS.find((vendor) => own.saved.has(vendor) && allowed?.has(vendor) !== false);
  const localAllowed = new Set(
    CONNECT_VENDORS.filter((vendor) => localOnlyRemoteRefusal({ env, provider: vendor }) === undefined),
  );
  const localUsual = (await firstStoredVendor(env, localAllowed)) ?? added(localAllowed);
  const usual = localUsual ?? (await firstStoredVendor(env)) ?? added();
  if (loadManagedSettings(env).settings.auth === undefined) {
    const localEnv = firstEnvKeyVendor(
      env,
      new Set([...own.refused, ...CONNECT_VENDORS.filter((vendor) => !localAllowed.has(vendor))]),
    );
    return localUsual ?? localEnv ?? usual ?? firstEnvKeyVendor(env, own.refused);
  }
  // The start of the chat checks the organization and says which one it wants. This question is only about the provider.
  const asked = withPermittedOrg(env);
  const permitted = (
    offers: readonly { vendor: ConnectVendor; authMode?: "oauth" | "apiKey" }[],
  ): ReadonlySet<string> =>
    new Set(
      signInAllowedCandidates(
        offers.map((offer) => ({ ...offer, configured: true })),
        asked,
        undefined,
      ).map(({ vendor }) => vendor),
    );
  const allowed = permitted(
    [...(await storedChatVendors(env))].map(([vendor, authMode]) => ({ vendor, authMode })),
  );
  const saved = (await firstStoredVendor(env, allowed)) ?? added(allowed);
  if (saved !== undefined) return saved;
  const keys = permitted(CONNECT_VENDORS.map((vendor) => ({ vendor })));
  const found = firstEnvKeyVendor(
    env,
    new Set(CONNECT_VENDORS.filter((vendor) => !keys.has(vendor) || own.refused.has(vendor))),
  );
  if (found === undefined) return usual ?? firstEnvKeyVendor(env, own.refused);
  if (usual !== undefined) {
    const label = VENDOR_PROFILES[found].label.replace(/ \(.*\)$/u, "");
    say(
      `The managed settings permit none of the saved providers, so Omega uses the key in ${vendorEnvApiKey(found, env)?.envVar}${vendorBillsRequests(found, env) ? `, and ${label} bills each request` : ""}.`,
    );
  }
  return found;
}

/** The Future AGI one-key gateway: its key and address do not bind another provider or model later. */
const ONE_KEY_ROUTE = "futureagi/gateway";

/** The provider of `--model <provider>/<model>`. A typed endpoint (`openai/codex/<model>` is the ChatGPT account) stays part of it. */
function canonicalRoute(ref: {
  readonly providerId: string;
  readonly endpointId?: string;
}): string {
  const vendor = chatProviderVendor(ref.providerId) ?? ref.providerId;
  return ref.endpointId === undefined ? vendor : `${vendor}/${ref.endpointId}`;
}

/** The refusals for `--model auto` with nothing to choose from: nothing is set up, or only a key the person said no to. */
const AUTO_MODEL_NOTHING_CONNECTED =
  "--model auto requires a configured vendor, and none is connected. Run `omega login <vendor> --api-key` (or set a provider API key env var), or omit --model to use the offline echo fallback.";
const AUTO_MODEL_REFUSED_KEYS =
  "--model auto found only a key you said no to, and nothing else is saved, so nothing was sent. Connect a provider with `omega login <vendor> --api-key`, or name the one to use with --backend.";

/**
 * What a chat that names no `--backend` uses when the company's rules forbid the saved Future AGI login: what it would use
 * without that login, when the rules permit it, and a line says so. Undefined when there is nothing: then the login stands
 * and its refusal names the rule.
 */
async function insteadOfGatewayLogin(
  io: ChatCommandIo,
  launchArgs: readonly string[],
  options: Parameters<typeof resolveChatBackend>[2],
): Promise<ChatBackendResolution | undefined> {
  const env = io.env ?? process.env;
  const choice =
    valueAfter(launchArgs, "--model") === undefined
      ? await personChatChoice(launchArgs, env, false)
      : undefined;
  const args = choice === undefined ? launchArgs : [...launchArgs, "--backend", choice.vendor];
  const lines: string[] = [];
  const found = await resolveChatBackend(io, args, {
    ...options,
    gatewayLogin: false,
    onNotice: (line) => lines.push(line),
  });
  if (!found.ok || found.resolvedCredentialVendor === undefined) return undefined;
  if (signInRuleRefusal(withPermittedOrg(env), found, found.resolvedCredentialVendor) !== undefined)
    return undefined;
  for (const line of [
    passedOverLoginLine(found.provider, found.resolvedCredentialVendor, env),
    ...lines,
  ])
    (options?.onNotice ?? writeStderrNotice)(line);
  return choice === undefined ? found : { ...found, route: choice.vendor };
}

/** Whether `--backend <vendor>` sends the key of the environment: it is set, and no account that the chat cannot run on goes before it. */
function envKeyGoesFirst(vendor: ConnectVendor, env: NodeJS.ProcessEnv): boolean {
  const key = vendorEnvApiKey(vendor, env);
  return key !== undefined && !accountBeforeKey(connectStorePath(env), vendor, key.envVar, env);
}
import { accountBeforeKey } from "../connect/agreed-key.js";

import { goneProviderOfModel, type GoneProvider } from "../gone-provider.js";

/** The same refusal for a model of a service that closed or moved. */
function goneModelWithoutBackendMessage(model: string, gone: GoneProvider): string {
  const next =
    gone.moved === undefined
      ? "Pass a --model of another provider (for example --model openai:gpt-6-luna)."
      : `Add the new address: ${gone.moved.add}`;
  return `--model ${model} names no backend, and none is configured. ${gone.what}. ${next}`;
}
import { wordToCopy } from "../copy-line.js";

/** Where the tokens of the person's Vertex AI key file come from when that is not Google: said once for each such service. */
function sayTokenLine(
  line: string | undefined,
  env: NodeJS.ProcessEnv,
  onNotice: ((line: string) => void) | undefined,
): void {
  if (line !== undefined && rememberDefaultModel("vertexTokens", line, env))
    (onNotice ?? ((text: string) => writeStderrNotice(`omega: ${text}`)))(line);
}

/** Set for a model that stands in the settings and that nobody typed for this start, while a person is at the chat. */
function savedModelOf(
  requested: string | undefined,
  options:
    | {
        readonly config?: ChatConfig;
        readonly onNotice?: (line: string) => void;
        readonly modelTyped?: boolean;
      }
    | undefined,
  io: ChatCommandIo,
): SavedModel | undefined {
  if (options?.modelTyped === true) return undefined; // also where the settings name the same one
  if (
    requested === undefined ||
    requested !== options?.config?.model ||
    options.onNotice === undefined
  )
    return undefined;
  return {
    forget: () => removeSavedModel(requested, io.workspace ?? process.cwd(), io.env ?? process.env),
  };
}
import type { SavedModel } from "./previous-default-model.js"; // last, so no line above moves
import { removeSavedModel } from "./config.js";

/** A gateway launch that names no model: the default resolveChatBackend starts a chat on (gatewayDefault). */
function unnamedGatewayLaunchModel(env: NodeJS.ProcessEnv, baseUrl: string): string {
  return resolveGatewayDefault({ ...env, OMEGA_MODEL_BASE_URL: baseUrl }, () => undefined, (id) => ({ id }) as unknown as ModelProvider, true).model;
}

/**
 * `--backend my-proxy --model my-proxy/<model>` for a provider the person added: the model without the provider's name. The
 * whole text is the name when that provider lists it, and when it is the model saved with that provider.
 */
function idAfterOwnProvider(
  backend: string,
  typed: string,
  env: NodeJS.ProcessEnv,
  saved?: ChatConfig,
): string | undefined {
  const id = backend.trim().toLowerCase();
  if (!/^[/:]\S/u.test(typed.slice(id.length)) || typed.slice(0, id.length).toLowerCase() !== id)
    return undefined;
  if (saved?.model === typed && saved.backend?.trim().toLowerCase() === id) return undefined;
  const provider = loadCustomProviders(env).find((added) => added.id.toLowerCase() === id);
  const listed = provider === undefined ? [] : [provider.defaultModel, ...provider.models];
  return provider === undefined ||
    listed.some((model) => model.toLowerCase() === typed.toLowerCase())
    ? undefined
    : typed.slice(id.length + 1);
}

/** `ref` with the id in its provider's spelling. An endpoint the person named has models of its own. */
function asProviderSpells(
  ref: ModelRef,
  env: NodeJS.ProcessEnv,
  registry: KnownModelIds,
): ModelRef {
  return ref.endpointId !== undefined
    ? ref
    : { ...ref, modelId: modelIdAsProviderSpells(ref.providerId, ref.modelId, env, registry) };
}
import { loadCustomProviders } from "./custom-providers/with-overlay.js";
import { localOnlyRemoteRefusal } from "../local-only-guard.js";
import type { ModelRef } from "@omega/core";

/**
 * The provider a chat starts with, with what the environment says about its route (`providers/route-overrides.ts`). A
 * provider the caller passed in stays as the caller made it, but a modality list nobody can read stops that chat too.
 */
export async function resolveChatBackend(
  ...[io, launchArgs, options]: Parameters<typeof resolveChatBackendRoute>
): Promise<ChatBackendResolution> {
  const env = io.env ?? process.env;
  const reading = readRouteOverrides(env);
  if (!reading.ok) return reading;
  const resolution = await resolveChatBackendRoute(io, launchArgs, options);
  if (!resolution.ok || io.provider !== undefined) return resolution;
  if (options !== undefined && ownField(options, "chatTurns") === true) {
    for (const notice of [...reading.notices, ...effortNotice(launchArgs, env)]) process.stderr.write(notice);
  }
  try {
    return { ...resolution, provider: withRouteOverrides(resolution.provider, reading.overrides) };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/** One line for an OMEGA_REASONING_EFFORT that names no level, which the chat otherwise passes over without a word. */
function effortNotice(args: readonly string[], env: NodeJS.ProcessEnv): readonly string[] {
  const named = ownEnvValue(env, "OMEGA_REASONING_EFFORT")?.trim();
  if (!named || args.includes("--effort") || args.includes("--reasoning-effort")) return [];
  if (resolveLaunchReasoningEffort([], env) !== undefined) return [];
  return ["omega chat: OMEGA_REASONING_EFFORT is NOT in force: it takes low, medium, high, xhigh, max or default.\n"];
}

import { ownField } from "../own-fields.js";
import { ownEnvValue, readRouteOverrides, withRouteOverrides } from "../providers/route-overrides.js";
import { resolveLaunchReasoningEffort } from "./atif-trajectory.js";
