/**
 * The RESOLVER — layer 4, and the only component that touches the registry, a credential and a
 * selection at once. It is also the only place `resolveSecret()` may be called.
 *
 * What it does, in order:
 *   1. resolve the reference against the registry        → endpoint + effective capabilities + limits
 *   2. pick the credential: the account named by the selection; else a stored OAUTH account; else
 *      the env var; else `<omega home>/<provider>.key`; else a stored API-KEY account; else keyless
 *      (see the precedence note in `bindCredential` — runtime-set raw keys rank above a persisted
 *      copy that may have drifted stale)
 *   3. bind the credential as a CLOSURE (never a stored string; Azure's provider takes its key itself) and build the transport
 *   4. stamp the resolved capabilities onto the returned `ModelProvider`
 *
 * Step 4 is what makes the whole program worth anything: from here on, *any* consumer of a
 * `ModelProvider` can ask what the route supports, instead of the constructing code being the only
 * thing that knows and then forgetting.
 */
import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  StructuredResponsesProvider,
  VERTEX_CREDENTIAL_ENV_KEYS,
  builtinModelRegistry,
  chatCompletionsTransportFlags,
  normalizeOpenAIBaseUrl,
  projectModelRequestForProviderToolResultMedia,
  requiredModalitiesForRequest,
  responsesTransportFlags,
  unsupportedModalities,
  vendorToolChoiceNoneOptions,
  withVendorToolChoiceNoneRecovery,
  type Modality, type ModelProvider,
  type ModelRequest,
  type ModelRegistry,
  type ModelSelection,
  type ResolvedRoute,
  type ResponsesTextVerbosity
} from "@omega/core";
import { codexModelVerbosity } from "../connect/codex-catalog.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { readProviderKeyFile } from "../connect/key-file.js";
import { isConnectVendor, isUnusedClaudeToken } from "../connect/store.js";
import { OLLAMA_LOCAL_BASE_URL, ollamaHostBaseUrl } from "../connect/ollama-host.js";
import { azureApiKeyProvider, azureOpenAIEndpoint, hasUnfilledPart, snowflakeBaseUrl } from "../connect/configured-endpoint.js";
import { anthropicBaseUrlFromEnv, vendorEnvApiKey } from "../connect/vendor-metadata.js"; import { usesOwnAddress } from "../connect/own-address.js"; import { createOpenAIAdaptiveProvider, openAiApiRefusesTemperature, type StructuredResponsesOptions } from "@omega/core";
import { createCopilotOAuthFetch, type CopilotGitHubTokenSource } from "../connect/copilot-token-exchange.js";
import { createGitLabOAuthFetch } from "../connect/gitlab-token-exchange.js";
import { ANTHROPIC_OAUTH_BETA, normalizeEnterpriseHost, resolveOAuthInferenceRoute } from "../connect/providers.js";
import { OmegaProviderStore } from "./provider-store.js";
import type { ProviderAccount, ProviderSecretMaterial } from "./account.js";
import { carryModelProviderDefaults, modelProviderDeclaration } from "@omega/core"; import { withOllamaContextWindow } from "../connect/ollama-context.js";

export type SelectionFailureCode =
  | "unknown_provider"
  | "unknown_endpoint"
  | "model_not_allowed"
  | "model_retired"
  | "no_credential"
  | "endpoint_not_configured"
  | "unsupported_transport";

export type SelectionResolution =
  | {
      readonly ok: true;
      readonly provider: ModelProvider;
      readonly route: ResolvedRoute;
      readonly account?: ProviderAccount;
      readonly credentialSource: "account" | "env" | "key-file" | "keyless";
    }
  | { readonly ok: false; readonly code: SelectionFailureCode; readonly message: string };

export interface ResolveSelectionOptions {
  readonly selection: ModelSelection;
  readonly registry?: ModelRegistry;
  readonly store?: OmegaProviderStore;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
  readonly firstByteTimeoutMs?: number;
  readonly streamIdleTimeoutMs?: number;
  /** Allow routing to a catalogued-deprecated model (an explicit user decision). */
  readonly allowDeprecated?: boolean;
  /** Keeps the sign-in of an account fresh while the provider uses it. Without it the stored token is sent as it is. */
  readonly signIn?: (account: ProviderAccount, material: SignInMaterial) => Promise<AccountSignIn | undefined>;
}

/**
 * Resolve a user's model selection into a live, capability-aware provider.
 *
 * NOTE ON ERRORS: every message below names a provider, an endpoint or an env var. None of them can
 * name a credential — the only place a secret exists in this function is inside a closure that is
 * called at egress.
 */
export async function resolveModelSelection(
  options: ResolveSelectionOptions
): Promise<SelectionResolution> {
  const registry = options.registry ?? builtinModelRegistry();
  const env = options.env ?? process.env;

  const routing = registry.resolveRoute({
    ref: options.selection.ref,
    ...(options.selection.capabilityOverrides !== undefined
      ? { userOverrides: options.selection.capabilityOverrides }
      : {}),
    ...(options.allowDeprecated !== undefined ? { allowDeprecated: options.allowDeprecated } : {})
  });
  if (!routing.ok) {
    return { ok: false, code: routing.code, message: routing.message };
  }
  const route = routing.route;
  const store = options.store ?? (await import("../chat/key-stores.js")).providerStoreFor(route.provider.id, env);
  const binding = await bindCredential({ route, selection: options.selection, store, env });
  if (!binding.ok) return binding;
  // F-L04-03: OAuth material on an Anthropic account came from a Claude subscription login (no other path
  // stores one), and Omega never sends it. Only an explicit `selection.accountId` reaches here with one
  // (default resolution filters on the endpoint's api-key-only `authMethods`); it is refused before any request.
  if (isUnusedClaudeToken(route.provider.id, binding.material.kind)) {
    return { ok: false, code: "no_credential", message: unusedClaudeAccountMessage(binding.account?.id) };
  }

  // Codex CLI parity on the ChatGPT-account backend: the same catalog verbosity connect/backend.ts sends.
  const verbosity = route.provider.id === "openai" && route.endpoint.id === "codex"
    ? codexModelVerbosity(route.ref.modelId, env)
    : undefined;
  if (route.provider.id === "azure" && binding.material.kind === "oauth") {
    return { ok: false, code: "unsupported_transport", message: azureSignInMessage(route.ref.modelId) };
  }
  const meta = binding.account?.meta;
  const effort = route.capabilities.reasoningEffort.value === "yes" ? options.selection.reasoningEffort : undefined;
  let addressed: ResolvedRoute;
  let azure: ModelProvider | undefined;
  try {
    addressed = withConfiguredAddress(route, env, meta);
    // Azure's own request, as `--backend azure` sends it: the deployment in the path, the key in `api-key`.
    if (route.provider.id === "azure" && binding.material.kind === "api-key") {
      azure = azureApiKeyProvider(route.ref.modelId, env, meta?.["resourceName"], { ...options, ...(effort !== undefined ? { reasoningEffort: effort } : {}) }, binding.material.secret.reveal());
    }
  } catch (error) {
    return { ok: false, code: "endpoint_not_configured", message: error instanceof Error ? error.message : String(error) };
  }
  const signIn = binding.account !== undefined && binding.material.kind === "oauth" ? await options.signIn?.(binding.account, binding.material) : undefined;
  const provider = azure ?? buildTransport({
    route: addressed,
    material: binding.material,
    ...(signIn !== undefined ? { signIn } : {}),
    ...(binding.notSignIn === true ? { notSignIn: true } : {}),
    env,
    ...(binding.account?.meta !== undefined ? { meta: binding.account.meta } : {}),
    ...(verbosity !== undefined ? { verbosity } : {}),
    ...(options.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: options.firstByteTimeoutMs } : {}),
    ...(options.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs } : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    ...(options.selection.reasoningEffort !== undefined
      ? { reasoningEffort: options.selection.reasoningEffort }
      : {})
  });
  if (provider === undefined) {
    return {
      ok: false,
      code: "unsupported_transport",
      message: isServiceAccountEndpoint(route)
        ? serviceAccountEndpointMessage(route)
        : `${route.provider.id}/${route.endpoint.id} uses the ${route.transport} transport, which the local CLI ` +
          `cannot construct from this credential. Pick another endpoint (see \`omega provider catalog ${route.provider.id}\`).`
    };
  }

  if (binding.account !== undefined) {
    // AWAITED, not fire-and-forget: an unawaited write outlives the call and can land after the
    // caller has torn its state down. `touch` already swallows its own failures, so awaiting it
    // cannot fail a model resolution — it only makes the write finish inside this call.
    await store.touch(binding.account.id);
  }

  return {
    ok: true,
    provider: withProviderCredential(withRouteIdentity(provider, { ...route, limits: servedRouteLimits(route, binding.material, env, options.fetch) }, binding.account?.id, binding.material.kind), boundCredential(binding, route, store, env)),
    route,
    ...(binding.account !== undefined ? { account: binding.account } : {}),
    credentialSource: binding.credentialSource
  };
}

/**
 * The API key {@link resolveModelSelection} binds for `selection`, for `omega provider check --live` alone: the same
 * route and the same credential order, so the key checked is the key a run with this selection sends. Only API-key
 * material is returned, as a closure (the key is read when the check sends it); OAuth, keyless and missing credentials
 * are `undefined`. Nothing is sent here.
 */
export async function boundApiKeyForLiveCheck(options: ResolveSelectionOptions): Promise<(() => string) | undefined> {
  const registry = options.registry ?? builtinModelRegistry();
  const env = options.env ?? process.env;
  const routing = registry.resolveRoute({
    ref: options.selection.ref,
    ...(options.allowDeprecated !== undefined ? { allowDeprecated: options.allowDeprecated } : {})
  });
  if (!routing.ok) return undefined;
  const store = options.store ?? (await import("../chat/key-stores.js")).providerStoreFor(routing.route.provider.id, env);
  const binding = await bindCredential({ route: routing.route, selection: options.selection, store, env });
  if (!binding.ok || binding.credentialSource === "keyless" || binding.material.kind !== "api-key") return undefined;
  const secret = binding.material.secret;
  return () => secret.reveal();
}

type BindResult =
  | {
      readonly ok: true;
      readonly material: ProviderSecretMaterial;
      readonly account?: ProviderAccount;
      readonly credentialSource: "account" | "env" | "key-file" | "keyless";
      /** The key goes to another server in place of the saved sign-in, which would have gone there. */
      readonly notSignIn?: true;
    }
  | { readonly ok: false; readonly code: "no_credential"; readonly message: string };

/** The credential for a route. A saved one is refused where a tool call would send it to another address. */
async function bindCredential(input: Parameters<typeof findCredential>[0]): Promise<BindResult> {
  const found = await findCredential(input);
  if (!found.ok || (found.credentialSource !== "account" && found.credentialSource !== "key-file")) return found;
  if (found.material.kind === "none") return found; // an account without a key: nothing of the person's is sent
  const saved = { signIn: found.material.kind === "oauth", meta: found.account?.meta };
  const message = savedKeyRefusal(input.route.provider.id, saved, input.env);
  return message === undefined ? found : { ok: false, code: "no_credential", message };
}

async function findCredential(input: {
  readonly route: ResolvedRoute;
  readonly selection: ModelSelection;
  readonly store: OmegaProviderStore;
  readonly env: NodeJS.ProcessEnv;
}): Promise<BindResult> {
  const { route, selection, store, env } = input;
  const view = await store.list();

  // 1. The selection may name an account explicitly. If it does and it is missing, that is an error,
  //    NOT a silent fall-through to some other credential the user did not choose.
  if (selection.accountId !== undefined) {
    const account = view.accounts.find((candidate) => candidate.id === selection.accountId);
    if (account === undefined) {
      return {
        ok: false,
        code: "no_credential",
        message: `Selection names account "${selection.accountId}", which is not configured here. Run \`omega provider list\`.`
      };
    }
    const material = await store.resolveSecret(account.id);
    if (material === undefined) {
      return {
        ok: false,
        code: "no_credential",
        message: `Account "${account.id}" has no stored credential. Re-add it with \`omega provider add\`.`
      };
    }
    return { ok: true, material, account, credentialSource: "account" };
  }

  // 2. The provider's default account, preferring one pinned to this endpoint.
  //
  //    PRECEDENCE (live-audited defect, found in a 2026-08-05 live society audit,
  //    "Defect 0"): a DEAD connect.json apiKey — lifted here as a legacy account — shadowed a
  //    working `~/.omega/openrouter.key` and every chat turn 401'd "User not found". So a stored
  //    OAUTH account keeps top precedence (refresh tokens / account binding that env vars and key
  //    files cannot express), while a stored API KEY is interchangeable raw-key material and ranks
  //    BELOW the runtime-set sources in steps 3 and 4.
  const candidates = view.accounts.filter(
    (account) =>
      account.providerId === route.provider.id &&
      (account.endpointId === undefined || account.endpointId === route.endpoint.id) &&
      route.endpoint.authMethods.includes(account.authMethod) && !(account.authMethod.includes("oauth") && agreedKeyInstead(route, store.dir, env))
  );
  const preferred =
    candidates.find((account) => account.id === view.defaults[route.provider.id]) ?? candidates[0];
  const preferredMaterial =
    preferred !== undefined ? await store.resolveSecret(preferred.id) : undefined;
  // A sign-in that a variable would send to another server gives way to a key in the environment (step 3).
  const keyNotSignIn =
    isConnectVendor(route.provider.id) &&
    keyGoesToOtherServer(route.provider.id, env, preferred?.meta);
  if (preferred !== undefined && preferredMaterial?.kind === "oauth" && !keyNotSignIn) {
    return { ok: true, material: preferredMaterial, account: preferred, credentialSource: "account" };
  }

  // 3. The zero-setup env fallback, unchanged in spirit from `resolveConnectBackend`.
  const envVar = route.provider.authMethods.find((method) => method.envVar !== undefined)?.envVar;
  const envKey = (envVar !== undefined ? env[envVar]?.trim() : undefined)
    || (route.provider.id === "anthropic" ? env.ANTHROPIC_AUTH_TOKEN?.trim() : undefined) || keyInsteadOfConnectAccount(route, view.accounts, store.dir, env);
  if (envKey) {
    return {
      ok: true,
      material: { kind: "api-key", secret: new RedactedSecret(envKey, `${route.provider.id}-env`) },
      credentialSource: "env",
      ...(keyNotSignIn && preferredMaterial?.kind === "oauth" ? { notSignIn: true } : {})
    };
  }

  // 4. The zero-setup KEY FILE (`<store dir>/<provider>.key`, aliases included — see
  //    `connect/key-file.ts`). Read from the store's own dir so OMEGA_HOME / OMEGA_PROFILE scoping —
  //    and test isolation — match providers.json exactly.
  const fileKey = await readProviderKeyFile(store.dir, route.provider.id, route.provider.aliases);
  if (fileKey !== undefined) {
    return {
      ok: true,
      material: { kind: "api-key", secret: new RedactedSecret(fileKey, `${route.provider.id}-key-file`) },
      credentialSource: "key-file"
    };
  }

  // 5. The stored api-key account. Below env/key-file on purpose: a dead persisted key must not
  //    shadow the working runtime-set sources (the audited defect this order fixes).
  if (preferred !== undefined && preferredMaterial !== undefined) {
    return { ok: true, material: preferredMaterial, account: preferred, credentialSource: "account" };
  }
  const sharedKey = route.provider.id === "google" ? env.GOOGLE_API_KEY?.trim() : undefined; if (sharedKey) return { ok: true, material: { kind: "api-key", secret: new RedactedSecret(sharedKey, "google-env") }, credentialSource: "env" }; // last: the name may belong to another Google service
  // 6. A local keyless server needs no credential at all.
  if (route.provider.keyless === true) {
    return {
      ok: true,
      material: { kind: "api-key", secret: new RedactedSecret("local", `${route.provider.id}-local`) },
      credentialSource: "keyless"
    };
  }

  if (isServiceAccountEndpoint(route)) {
    return { ok: false, code: "no_credential", message: serviceAccountEndpointMessage(route) };
  }
  return {
    ok: false,
    code: "no_credential",
    message:
      `No ${route.provider.id} credential is configured here. ${isConnectVendor(route.provider.id) ? "Store" : "Add"} one with ` +
      (isConnectVendor(route.provider.id) ? `\`omega login ${route.provider.id} --api-key\`` : `\`omega provider add ${route.provider.id} --key-stdin\``) +
      (envVar !== undefined ? `, or set ${envVar}.` : ".")
  };
}

/** Why an Anthropic account holding an OAuth token is not used, and the two routes that work. */
function unusedClaudeAccountMessage(accountId: string | undefined): string {
  return (
    `${accountId !== undefined ? `Account "${accountId}"` : "The anthropic credential"} holds an OAuth token from a ` +
    "Claude subscription login, which Omega no longer sends: Anthropic does not permit third-party applications to route requests " +
    "through Claude plan credentials. Run `omega login claude` for an Anthropic API key (metered), or use your " +
    "Claude plan through Claude Code itself: `omega code-worker chat --provider claude-code`."
  );
}

/** The endpoint authenticates with a service account only (google/vertex), never an API key. */
function isServiceAccountEndpoint(route: ResolvedRoute): boolean {
  return route.endpoint.authMethods.includes("service-account") && !route.endpoint.authMethods.includes("api-key");
}

/**
 * google/vertex: this resolver never builds the `vertex-gemini-stream` transport, and the provider-wide
 * API-key env var (GEMINI_API_KEY) belongs to the `api` endpoint. The working CLI path is the chat's
 * Vertex backend, which uses core's shared credential env chain (chat/vertex-backend.ts).
 */
function serviceAccountEndpointMessage(route: ResolvedRoute): string {
  return (
    `${route.provider.id}/${route.endpoint.id} authenticates with a Google Cloud service account, not an API key, ` +
    `and this resolver does not build its ${route.transport} transport. Use \`omega chat --backend vertex\` with ` +
    `one of ${VERTEX_CREDENTIAL_ENV_KEYS.join(", ")} set to the service-account JSON key path ` +
    `(plus GOOGLE_CLOUD_PROJECT when the key has no project_id).`
  );
}

/** Why a stored Azure sign-in is not used here (its token comes from the Azure CLI, connect/backend.ts), and the form that uses it. */
function azureSignInMessage(deployment: string): string {
  return (
    "azure/api takes an Azure OpenAI API key here, and the azure account in use is an Azure CLI sign-in. " +
    `Use the sign-in with \`omega chat --backend azure --model ${wordToCopy(deployment, "DEPLOYMENT")}\`.`
  );
}

/**
 * Resolve the bearer at egress. A closure cannot be serialized, which is the strongest form of I4. A
 * stored keyless account (`omega provider add ollama|lmstudio`, auth=none) binds an empty token, and the
 * chat-completions and responses transports send no `Authorization` header for an empty token.
 */
function bearer(material: ProviderSecretMaterial): (() => string) | undefined {
  switch (material.kind) {
    case "api-key":
      return () => material.secret.reveal();
    case "oauth":
      return () => material.access.reveal();
    case "none":
      return () => "";
    default:
      return undefined;
  }
}

/**
 * The GitHub token a stored Copilot OAuth account holds, for the Copilot token exchange, when the caller gave no
 * `signIn` to renew it: this resolver only reads credentials (connect/backend.ts owns the refresh and its write).
 */
function storedGitHubTokenSource(material: Extract<ProviderSecretMaterial, { readonly kind: "oauth" }>): CopilotGitHubTokenSource {
  return {
    getToken: () => material.access.reveal(),
    ensureFresh: async () => undefined,
    refreshOnUnauthorized: async () => false
  };
}

/** The GitHub Enterprise Copilot chat origin, as the Connect route builds it (connect/backend.ts vendorBaseUrl). */
function copilotChatBaseUrl(enterpriseHost: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  const raw = enterpriseHost?.trim() || env["GH_HOST"]?.trim();
  if (!raw) return undefined;
  try {
    const normalized = normalizeEnterpriseHost(raw);
    return normalized !== undefined ? `https://copilot-api.${normalized.host}` : undefined;
  } catch {
    // A malformed GH_HOST keeps the public Copilot endpoint, as the Connect route does.
    return undefined;
  }
}

function buildTransport(input: {
  readonly route: ResolvedRoute;
  readonly material: ProviderSecretMaterial;
  readonly signIn?: AccountSignIn;
  readonly notSignIn?: true;
  readonly env?: NodeJS.ProcessEnv;
  readonly meta?: Readonly<Record<string, string>>;
  readonly fetch?: typeof fetch;
  readonly firstByteTimeoutMs?: number;
  readonly streamIdleTimeoutMs?: number;
  readonly reasoningEffort?: string;
  readonly verbosity?: ResponsesTextVerbosity;
}): ModelProvider | undefined {
  const { route, material, signIn } = input;
  const env = input.env ?? process.env;
  const token = bearer(material);
  if (token === undefined) return undefined;
  const id = route.ref.modelId;
  const customOpenAiBase = route.provider.id === "openai" && route.endpoint.id === "api" && env.OPENAI_BASE_URL?.trim()
    ? normalizeOpenAIBaseUrl(env.OPENAI_BASE_URL)
    : undefined;
  const oauthRoute =
    material.kind === "oauth" && isConnectVendor(route.provider.id)
      ? resolveOAuthInferenceRoute(route.provider.id, env, input.meta)
      : undefined;
  const mergedDefaultHeaders =
    route.endpoint.defaultHeaders !== undefined || oauthRoute?.defaultHeaders !== undefined
      ? { ...(route.endpoint.defaultHeaders ?? {}), ...(oauthRoute?.defaultHeaders ?? {}) }
      : undefined;
  const common = {
    id,
    model: route.ref.modelId,
    baseUrl: customOpenAiBase ?? oauthRoute?.baseUrl ?? route.endpoint.baseUrl,
    token,
    ...(mergedDefaultHeaders !== undefined ? { defaultHeaders: mergedDefaultHeaders } : {}),
    ...(input.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: input.firstByteTimeoutMs } : {}),
    ...(input.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: input.streamIdleTimeoutMs } : {}),
    ...(signIn !== undefined ? { fetch: signIn.fetch } : input.fetch !== undefined ? { fetch: input.fetch } : {})
  };

  // The Copilot chat API refuses the GitHub OAuth token a Copilot login stores: it takes a short-lived Copilot API token
  // exchanged for it, as the Connect route sends (connect/backend.ts). The raw GitHub token only goes to the exchange.
  // The GitHub Enterprise host stored with a GitHub Copilot login.
  const enterpriseHost = input.meta?.["enterpriseHost"];
  const useCopilotExchange =
    route.provider.id === "github-copilot" && material.kind === "oauth" && route.transport === "chat-completions";
  const copilotBaseUrl = useCopilotExchange || (route.provider.id === "github-copilot" && input.notSignIn === true)
    ? copilotChatBaseUrl(enterpriseHost, env) ?? common.baseUrl
    : common.baseUrl;
  const copilotExchangeFetch = useCopilotExchange
    ? createCopilotOAuthFetch({
        tokenManager: signIn ?? storedGitHubTokenSource(material),
        baseFetch: modelRequestFetch(input.fetch),
        compatBaseUrl: copilotBaseUrl ?? "",
        enterpriseHost,
        env
      })
    : undefined;
  const useGitLabExchange = route.provider.id === "gitlab" && material.kind === "oauth" && route.transport === "chat-completions";
  const gitlabBaseUrl = useGitLabExchange ? common.baseUrl : common.baseUrl;
  const gitlabExchangeFetch = route.provider.id === "gitlab"
    ? createGitLabOAuthFetch({
        tokenManager: material.kind === "oauth"
          ? signIn ?? storedGitHubTokenSource(material)
          : {
              getToken: () => token(),
              ensureFresh: async () => undefined,
              refreshOnUnauthorized: async () => false
            },
        baseFetch: modelRequestFetch(input.fetch),
        compatBaseUrl: gitlabBaseUrl ?? "",
        instanceUrl: input.meta?.gitlabInstanceUrl?.trim() || env["GITLAB_INSTANCE_URL"]?.trim() || "https://gitlab.com"
      })
    : undefined;

  const exchangeFetch = copilotExchangeFetch ?? gitlabExchangeFetch;
  const own = { ...input, model: route.ref.modelId, vendor: route.provider.id, baseUrl: common.baseUrl ?? "", ...(material.kind === "api-key" ? { apiKey: token() } : {}), ...(common.defaultHeaders !== undefined ? { headers: common.defaultHeaders } : {}) };
  const ownLimits = localServerCallOptions(own); // none in place of a default: loading a model has no fixed time
  const { totalTimeoutMs, firstByteTimeoutMs, streamIdleTimeoutMs, timeoutMs, fetch: fetchImpl }: LocalServerCallOptions = { ...input, ...ownLimits };
  const withLocalContextWindow = (provider: ModelProvider): ModelProvider => route.provider.id !== "ollama" ? provider : withOllamaContextWindow(provider, {
    model: route.ref.modelId, baseUrl: common.baseUrl, apiKey: token(),
    ...(totalTimeoutMs !== undefined ? { totalTimeoutMs } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs } : {}),
    ...(streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs } : {}),
    ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {})
  });
  switch (route.transport) {
    case "chat-completions":
      // As its default model in connect/backend.ts: OpenAI's newer models take tools and reasoning together only over the Responses API.
      if (route.provider.id === "apertis" && openAiApiRefusesTemperature(id)) return createOpenAIAdaptiveProvider({
        ...common, env, supportsTemperature: false,
        ...(input.reasoningEffort !== undefined && route.capabilities.reasoningEffort.value === "yes" ? { reasoningEffort: input.reasoningEffort } : {})
      });
      // The vendor's `toolChoice: "none"` handling, as on the core `vendor:model` route (Gemini as text, Groq's recovery).
      return withLocalServerPatience(withLocalContextWindow(withVendorToolChoiceNoneRecovery(route.provider.id, new ChatCompletionsCompatibleProvider({
        ...withOpenRouterSelectionOptions(common, copilotBaseUrl, input.env),
        baseUrl: copilotBaseUrl,
        token: useCopilotExchange || useGitLabExchange ? () => "omega-managed-oauth" : common.token,
        ...(exchangeFetch !== undefined ? { fetch: exchangeFetch } : {}),
        ...chatCompletionsTransportFlags(route.capabilities),
        ...vendorToolChoiceNoneOptions(route.provider.id),
        ...(input.reasoningEffort !== undefined && route.capabilities.reasoningEffort.value === "yes"
          ? { reasoningEffort: input.reasoningEffort }
          : {}),
        ...ownLimits
      }))), own);
    case "responses":
      return responsesTransport(customOpenAiBase !== undefined && usesOwnAddress("openai", env), env, {
        ...common,
        // DERIVED, not restated. This is the line that makes the two Codex construction sites agree.
        ...responsesTransportFlags(route.capabilities, route.endpoint),
        // Not known to refuse a cap (a ChatGPT account does): a limit the person set is sent. Omega's own default is not,
        // because OpenAI refuses a limit above the model's own, and the registry does not know that one.
        honorsMaxOutputTokens: route.capabilities.honorsMaxOutputTokens.value === "yes" ||
          (route.capabilities.honorsMaxOutputTokens.value !== "no" && Number(env["OMEGA_MAX_OUTPUT_TOKENS"]) > 0),
        ...(input.reasoningEffort !== undefined && route.capabilities.reasoningEffort.value === "yes"
          ? { reasoningEffort: input.reasoningEffort }
          : {}),
        ...(input.verbosity !== undefined ? { verbosity: input.verbosity } : {})
      });
    case "anthropic-messages": {
      const customAnthropicBase = route.provider.id === "anthropic" ? anthropicBaseUrlFromEnv(env) : undefined;
      const resolvedAnthropicBase = customAnthropicBase ?? (route.endpoint.baseUrl ? route.endpoint.baseUrl.replace(/\/+$/u, "").replace(/\/v1(?:\/messages)?$/iu, "") : undefined);
      return new AnthropicMessagesProvider({
        id,
        model: route.ref.modelId,
        authMode: material.kind === "oauth" ? "oauth" : "apiKey",
        token, ...personPacedRequests(),
        ...(material.kind === "oauth" ? { betas: [ANTHROPIC_OAUTH_BETA] } : {}),
        ...(signIn !== undefined ? { token: async () => { await signIn.ensureFresh(); return signIn.getToken(); }, onUnauthorized: async () => { await signIn.refreshOnUnauthorized(); } } : {}),
        ...(resolvedAnthropicBase !== undefined && resolvedAnthropicBase.length > 0 ? { baseUrl: resolvedAnthropicBase } : {}),
        ...(input.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: input.firstByteTimeoutMs } : {}),
        ...(input.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: input.streamIdleTimeoutMs } : {}),
        ...(input.fetch !== undefined ? { fetch: input.fetch } : {})
      });
    }
    default:
      // vertex-gemini-stream needs a service account + project + region; that binding lives on the
      // server side, and pretending otherwise here would be a lie about what is configured.
      return undefined;
  }
}

/**
 * Stamp the resolved capabilities, limits and route identity onto the provider. The delegate keeps
 * its own `generate`/`stream`; only the descriptive surface is replaced.
 */
export function withRouteIdentity(
  provider: ModelProvider,
  route: ResolvedRoute,
  accountId?: string,
  authMethod?: string
): ModelProvider {
  const generate = provider.generate.bind(provider);
  const stream = provider.stream?.bind(provider);
  // Transport classes describe what their wire format can carry in principle. A concrete route is
  // narrower: unknown is a hard-gate failure, never permission to send media to an unproven model.
  const routeProves = (modality: Modality): boolean => {
    switch (modality) {
      case "image": return routeReadsPictures(route);
      case "audio": return route.capabilities.audioInput.value === "yes";
      case "video": return route.capabilities.videoInput.value === "yes";
      case "file": return routeReadsPdfs(route);
      // Text and event are not represented by media-input hard gates; retain only the transport's
      // own declaration for them.
      // A search result is text with a source, so it needs no media-input gate either.
      case "text":
      case "event":
      case "search_result":
        return true;
    }
  };
  const supports = Object.freeze(provider.supports.filter(routeProves));
  const toolResultMedia = provider.toolResultMedia === undefined
    ? undefined
    : provider.toolResultMedia.filter((modality) => routeProves(modality) && (modality === "search_result" || supports.includes(modality)));
  const admittedToolResultMedia = toolResultMedia !== undefined && toolResultMedia.length > 0
    ? Object.freeze(toolResultMedia)
    : undefined;
  const routeIdentity: ModelRouteIdentity = {
    providerId: route.ref.providerId,
    endpointId: route.ref.endpointId,
    modelId: route.ref.modelId,
    ...(accountId !== undefined ? { accountId } : {})
  };
  // A subscription login (a Claude subscription, a ChatGPT account) is billed by the account's plan, not per token.
  if (authMethod === "oauth") declareRouteBilling(routeIdentity, "plan");
  let wrapped: ModelProvider;
  const physicalRequest = (request: ModelRequest): ModelRequest => {
    const projected = projectModelRequestForProviderToolResultMedia(wrapped, request);
    const unsupported = unsupportedModalities(wrapped, requiredModalitiesForRequest(projected));
    if (unsupported.length > 0) {
      throw new Error(
        `Model provider ${wrapped.id} does not support required modalities: ${unsupported.join(", ")}.`
      );
    }
    return projected;
  };
  wrapped = {
    id: provider.id,
    supports,
    ...(admittedToolResultMedia !== undefined ? { toolResultMedia: admittedToolResultMedia } : {}),
    // This is an intersection too: the adapter must explicitly enforce the cap and the route must
    // not forbid it. An unknown registry claim cannot erase a concrete adapter guarantee, while the
    // Codex endpoint's observed `no` still wins.
    honorsMaxOutputTokens:
      provider.honorsMaxOutputTokens === true &&
      route.capabilities.honorsMaxOutputTokens.value !== "no",
    ...(provider.hardBudget !== undefined ? { hardBudget: provider.hardBudget } : {}),
    // The route's own self-description. See `model-provider-declaration.ts`: this is the field set whose
    // loss across wrappers kept GATE-EE-001's reservation fix off the wire on all 101 live attempts.
    ...modelProviderDeclaration(provider),
    ...(provider.billing !== undefined ? { billing: provider.billing } : {}),
    capabilities: route.capabilities,
    limits: route.limits,
    route: routeIdentity,
    generate: async (request) => await generate(physicalRequest(request)),
    ...(stream !== undefined
      ? {
          async *stream(request) {
            yield* stream(physicalRequest(request));
          }
        }
      : {})
  };
  // The route stamp changes no provider default: `omega contract` and `model.requested` read the delegate's defaults.
  carryModelProviderDefaults(provider, wrapped); carryLocalServerPatience(provider, wrapped);
  // Keep metadata arrays/objects immutable, while leaving the outer provider facade extensible so
  // downstream `Proxy` decorators (e.g. seller re-identification and reported-cost wrappers) never
  // trip ECMA-262 frozen-target `get` invariants at runtime.
  Object.freeze(routeIdentity);
  return wrapped;
}

type ModelRouteIdentity = NonNullable<ModelProvider["route"]>;

/**
 * How a route is billed when it is not billed per token at a vendor's list price, as `omega chat` prices a turn
 * (`chat/turn-cost.ts`, MA-N6-b, lead ruling 213 (d) and (e)):
 *
 * - `plan`: a subscription login. The ChatGPT-account (Codex) endpoint, by its endpoint, whatever model it
 *   carries, and every route a provider was built for with an OAuth credential (the Claude subscription login on
 *   Anthropic's `api` endpoint, which API keys share, so only the credential tells them apart). The account's plan
 *   pays for the calls; no per-token price applies.
 * - `gateway`: `--backend gateway`, priced at the cost the gateway reports for each call
 *   (`chat/gateway-billed-cost.ts`), never by a model name.
 */
export type ModelRouteBilling = "plan" | "gateway";

/**
 * Declared billings, keyed by the route object itself. Every wrapper forwards a provider's `route` by reference
 * (`modelProviderDeclaration` in `@omega/core`, the chat's reasoning-effort wrapper), so the declaration follows the
 * route through core's retry and deadline wrappers without a field `ModelRouteIdentity` does not have.
 */
const declaredRouteBillings = new WeakMap<ModelRouteIdentity, ModelRouteBilling>();

/** Declares how `route` is billed (see {@link ModelRouteBilling}). */
export function declareRouteBilling(route: ModelRouteIdentity, billing: ModelRouteBilling): void {
  declaredRouteBillings.set(route, billing);
}

/**
 * How `route` is billed, or `undefined` for a route billed per token (priced at its vendor's list price when the
 * list names the model). The Codex endpoint is `plan` by its endpoint id alone.
 */
export function routeBilling(route: ModelRouteIdentity | undefined): ModelRouteBilling | undefined {
  if (route === undefined) return undefined;
  if (route.providerId === "openai" && route.endpointId === "codex") return "plan";
  return declaredRouteBillings.get(route);
}

/**
 * The route at the address the user configured; throws, naming what to set, when there is none. Every credential this
 * resolver binds goes to this address, so a route whose catalog address still has a part to fill in (`{resource}`) never
 * gets as far as a request. A service-account route (google/vertex) passes: nothing is built for it, and its refusal says why.
 */
function withConfiguredAddress(route: ResolvedRoute, env: NodeJS.ProcessEnv, meta: Readonly<Record<string, string>> | undefined): ResolvedRoute {
  const at = (baseUrl: string): ResolvedRoute => ({ ...route, endpoint: { ...route.endpoint, baseUrl } });
  if (route.provider.id === "azure") return at(azureOpenAIEndpoint(env, meta?.["resourceName"]));
  if (route.provider.id === "snowflake-cortex") return at(snowflakeBaseUrl(route.endpoint.baseUrl, env, meta?.["snowflakeAccount"]));
  if (hasUnfilledPart(route.endpoint.baseUrl) && !isServiceAccountEndpoint(route)) {
    throw new Error(`The address of ${route.provider.id}/${route.endpoint.id}, ${route.endpoint.baseUrl}, has a part to fill in, and no setting fills it.`);
  }
  return withOllamaHost(route, env);
}

/**
 * The route with Ollama's address read from OLLAMA_HOST, as `--backend ollama` reads it (connect/ollama-host.ts), so
 * `--model ollama/<model>` reaches the same server. Only the built-in local address is replaced: an endpoint a user
 * configured elsewhere keeps its own.
 */
function withOllamaHost(route: ResolvedRoute, env: NodeJS.ProcessEnv): ResolvedRoute {
  const host = route.provider.id === "ollama" && route.endpoint.baseUrl === OLLAMA_LOCAL_BASE_URL ? ollamaHostBaseUrl(env) : undefined;
  return host === undefined ? route : { ...route, endpoint: { ...route.endpoint, baseUrl: host } };
}

/** Where the credential of `binding` was read, so a chat can tell when it was removed. */
function boundCredential(binding: Extract<BindResult, { readonly ok: true }>, route: ResolvedRoute, store: OmegaProviderStore, env: NodeJS.ProcessEnv): ProviderCredential | undefined {
  const { material, account, credentialSource } = binding;
  const vendor = route.provider.id;
  const key = material.kind === "api-key" ? material.secret.reveal() : undefined;
  if (credentialSource === "env") return { vendor, source: "env", authMode: "apiKey", place: "env", held: async () => true };
  if (credentialSource === "key-file") {
    return { vendor, source: "key-file", authMode: "apiKey", place: "key-file", held: async () => (await readProviderKeyFile(store.dir, vendor, route.provider.aliases)) === key };
  }
  return account === undefined ? undefined : { vendor, source: "store", authMode: key === undefined ? "oauth" : "apiKey", place: account.provenance === "connect-v1" ? "connect" : account.id, held: () => providerAccountHeld(store, account.id, key), meta: account.meta, ...(key === undefined ? { elsewhere: otherServerFor(vendor, env, account.meta) } : {}) };
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { providerAccountHeld, withProviderCredential, type ProviderCredential } from "../connect/provider-credential.js";
import { savedKeyRefusal } from "../connect/saved-key-address.js"; import { otherServerFor } from "../connect/other-server.js"; import { keyGoesToOtherServer } from "../connect/own-address.js";

type SignInMaterial = Extract<ProviderSecretMaterial, { readonly kind: "oauth" }>;

/** The present token of a sign-in, and a `fetch` that sends it and renews it (connect/backend.ts `accountSignIn`). */
export interface AccountSignIn extends CopilotGitHubTokenSource {
  readonly fetch: typeof fetch;
}

/** Whether a chat sends pictures to this route's model. It has to be known that the model reads them. */
export function routeReadsPictures({ ref, capabilities }: Pick<ResolvedRoute, "ref" | "capabilities">): boolean {
  const { value } = capabilities.visionInput;
  return value === "yes" || (value === "unknown" && everyModelSeesImages(ref));
}

/**
 * The same for a PDF, the only file that a chat attaches. Anthropic and OpenAI read one with every model that sees
 * images; of Claude that is said of the present models, not of Claude 3 (platform.claude.com, PDF support, read 2026-12-25).
 */
function routeReadsPdfs({ ref, capabilities }: Pick<ResolvedRoute, "ref" | "capabilities">): boolean {
  const { value } = capabilities.fileInput;
  if (value !== "unknown") return value === "yes";
  return ["anthropic", "openai"].includes(ref.providerId) && !/^claude-3/iu.test(ref.modelId) && everyModelSeesImages(ref);
}

/**
 * Models whose makers document image input for the whole family, so no model list is needed to know it: every Claude since
 * Claude 3, every Gemini, and OpenAI's GPT-4o, GPT-4.1 and GPT-5 chat models (not their audio, search or text-only siblings).
 * And the one model that a Kimi sign-in has.
 */
function everyModelSeesImages(ref: { readonly providerId: string; readonly modelId: string }): boolean {
  switch (ref.providerId) {
    case "anthropic":
      return /^claude-(?!1|2|instant)/iu.test(ref.modelId);
    case "google":
      return /^(?:models\/)?gemini-\d/iu.test(ref.modelId);
    case "openai":
      if (/^gpt-(?:4o|4\.1|5(?:\.\d+)?)(?:-(?:mini|nano|pro))?(?:-\d{4}-\d{2}-\d{2})?$/iu.test(ref.modelId)) return true;
      // Behind an address of the person's own (OPENAI_BASE_URL) the model may be of another maker, and its name says so.
      return !/^(?:gpt|chatgpt|codex|o\d)/iu.test(ref.modelId) && gatewayRouteReadsImages(ref.modelId);
    case "moonshot": // the model of a Kimi sign-in: www.kimi.com/en/help/kimi-code/models, read 2026-12-25
      return ref.modelId === "kimi-for-coding";
    default:
      return false;
  }
}

/**
 * The Responses API. A server of the person's own may have only Chat Completions: its 404 or 405 to the first request turns to
 * that for good, as `--backend openai --model <name>` finds it out (connect/backend.ts). Every other answer stays as it is, and
 * at the vendor's address there is one API and one request.
 */
function responsesTransport(ownServer: boolean, env: NodeJS.ProcessEnv, options: StructuredResponsesOptions & { readonly baseUrl: string }): ModelProvider {
  if (!ownServer) return new StructuredResponsesProvider(options);
  const token = Object.hasOwn(options, "token") ? options.token : undefined, { id, model, baseUrl, defaultHeaders, fetch: send, firstByteTimeoutMs, streamIdleTimeoutMs, reasoningEffort } = options;
  return createOpenAIAdaptiveProvider({
    id, model, baseUrl, env,
    responsesFirst: options,
    ...toolPictures(model, env),
    ...(token !== undefined ? { token } : {}),
    ...(defaultHeaders !== undefined ? { defaultHeaders } : {}),
    ...(send !== undefined ? { fetch: send } : {}),
    ...(firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs } : {}),
    ...(streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs } : {}),
    ...(typeof reasoningEffort === "string" ? { reasoningEffort } : {}),
    ...(openAiApiRefusesTemperature(model) ? { supportsTemperature: false } : {})
  });
}

/** Whether the accounts of this provider are passed over: the chat cannot run on them, and the person said yes to the key in the environment. */
function agreedKeyInstead(route: ResolvedRoute, home: string, env: NodeJS.ProcessEnv): boolean {
  const vendor = route.provider.id;
  return isConnectVendor(vendor) && route.endpoint.authMethods.includes("api-key") && agreedKeyBeside(home, vendor, { authMode: "oauth" }, env);
}

/** The agreed key when such an account is the one of connect.json: it then goes before a key file too, as in `resolveConnectBackend`. */
function keyInsteadOfConnectAccount(route: ResolvedRoute, accounts: readonly ProviderAccount[], home: string, env: NodeJS.ProcessEnv): string | undefined {
  const vendor = route.provider.id;
  const signedIn = accounts.some((account) => account.providerId === vendor && (Object.hasOwn(account, "provenance") ? account.provenance : undefined) === "connect-v1" && account.authMethod.includes("oauth"));
  return signedIn && isConnectVendor(vendor) && agreedKeyInstead(route, home, env) ? vendorEnvApiKey(vendor, env)?.value : undefined;
}
import { agreedKeyBeside } from "../connect/agreed-key.js";

/** The route's limits, or the ones that ship with Omega, with the window its server really holds when that is a local one. */
function servedRouteLimits(route: ResolvedRoute, material: ProviderSecretMaterial, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch | undefined): ResolvedRoute["limits"] {
  const { baseUrl } = withOllamaHost(route, env).endpoint;
  const token = material.kind === "api-key" ? bearer(material)?.() : undefined;
  const limits = withShippedModelLimits(route.limits, route.ref.providerId, route.ref.modelId) ?? {};
  if (route.transport !== "chat-completions" || baseUrl === undefined || material.kind === "oauth") return limits;
  return withServedContextWindow(limits, {
    model: route.ref.modelId, baseUrl, vendor: route.provider.id,
    ...(typeof token === "string" ? { apiKey: token } : {}),
    ...(route.endpoint.defaultHeaders !== undefined ? { headers: route.endpoint.defaultHeaders } : {}),
    ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {})
  }) ?? limits;
}
import { withServedContextWindow } from "../connect/served-context-window.js";
import { carryLocalServerPatience, localServerCallOptions, withLocalServerPatience, type LocalServerCallOptions } from "../connect/local-server-patience.js";
import { wordToCopy } from "../copy-line.js";
// Imported last (imports are hoisted) so the lines above keep the numbers the docs cite.
import { withShippedModelLimits } from "@omega/core";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { gatewayRouteReadsImages } from "@omega/core";
import { toolPictures } from "../connect/tool-pictures.js";
import { modelRequestFetch } from "../connect/model-request-fetch.js";

// Kept last so the lines above keep the numbers the docs cite.
const CLI_OPENROUTER_DEFAULT_REFERER = "https://github.com/future-agi/omega";
const CLI_OPENROUTER_DEFAULT_TITLE = "Omega";
const CLI_OPENROUTER_DEFAULT_CATEGORIES = "cli-agent,programming-app";

function isCliOpenRouterAttributionHost(baseUrl: string | undefined): boolean {
  if (typeof baseUrl !== "string") return false;
  const trimmed = baseUrl.trim();
  if (trimmed.length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  let host = parsed.hostname.toLowerCase();
  while (host.endsWith(".")) host = host.slice(0, -1);
  if (host === "openrouter.ai") return true;
  if (!host.endsWith(".openrouter.ai")) return false;
  const prefix = host.slice(0, -".openrouter.ai".length);
  return prefix.length > 0 && prefix.split(".").every((label) => {
    if (label.length === 0) return false;
    for (let i = 0; i < label.length; i += 1) {
      const code = label.charCodeAt(i);
      const isAlphaNum = (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
      if (isAlphaNum) continue;
      if (code === 45 && i > 0 && i < label.length - 1) continue;
      return false;
    }
    return true;
  });
}

function readCliOpenRouterEnv(env: Record<string, string | undefined>, name: string): string | undefined {
  if (!Object.hasOwn(env, name)) return undefined;
  const raw = env[name];
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isCliOpenRouterHeaderText(value: string, maxLength: number): boolean {
  if (value.length === 0 || value.length > maxLength) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

function isCliOpenRouterReferer(value: string): boolean {
  if (value.length === 0 || value.length > 512) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  try {
    const parsed = new URL(value);
    return (parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.username === "" && parsed.password === "";
  } catch {
    return false;
  }
}

function isCliOpenRouterOff(env: Record<string, string | undefined>): boolean {
  for (const name of ["OMEGA_OPENROUTER_ATTRIBUTION", "OMEGA_OPENROUTER_APP_ATTRIBUTION"] as const) {
    const raw = readCliOpenRouterEnv(env, name)?.toLowerCase();
    if (raw === "0" || raw === "false" || raw === "off") return true;
  }
  return false;
}

function hasHeaderCaseInsensitive(headers: Record<string, string> | undefined, targetLower: string): boolean {
  if (headers === undefined) return false;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === targetLower) return true;
  }
  return false;
}

function withOpenRouterSelectionOptions<T extends { readonly defaultHeaders?: Record<string, string> }>(
  common: T,
  baseUrl: string | undefined,
  explicitEnv: NodeJS.ProcessEnv | undefined
): T & { readonly openRouter?: { readonly appAttribution: false | { readonly url?: string; readonly title?: string } } } {
  if (explicitEnv === undefined || !isCliOpenRouterAttributionHost(baseUrl)) return common;
  if (isCliOpenRouterOff(explicitEnv)) {
    return { ...common, openRouter: { appAttribution: false } };
  }
  const envReferer = readCliOpenRouterEnv(explicitEnv, "OMEGA_OPENROUTER_REFERER");
  const envTitle = readCliOpenRouterEnv(explicitEnv, "OMEGA_OPENROUTER_TITLE");
  const envCategories = readCliOpenRouterEnv(explicitEnv, "OMEGA_OPENROUTER_CATEGORIES");
  const url = envReferer !== undefined && isCliOpenRouterReferer(envReferer) ? envReferer : CLI_OPENROUTER_DEFAULT_REFERER;
  const title = envTitle !== undefined && isCliOpenRouterHeaderText(envTitle, 128) ? envTitle : CLI_OPENROUTER_DEFAULT_TITLE;
  const categories =
    envCategories !== undefined && isCliOpenRouterHeaderText(envCategories, 256)
      ? envCategories
      : CLI_OPENROUTER_DEFAULT_CATEGORIES;
  const defaultHeaders = hasHeaderCaseInsensitive(common.defaultHeaders, "x-openrouter-categories")
    ? common.defaultHeaders
    : { "X-OpenRouter-Categories": categories, ...(common.defaultHeaders ?? {}) };
  return {
    ...common,
    ...(defaultHeaders !== undefined ? { defaultHeaders } : {}),
    openRouter: { appAttribution: { url, title } }
  };
}

/** A person reads and thinks between two messages of a chat, often for longer than a five-minute cache entry lives. */
const PERSON_PAUSE_MS = 15 * 60_000;

/**
 * The gap between requests that a provider can expect, as an option for it. With a person at the terminal their pauses
 * set it, so cached text is written for an hour. A script sends one request after the other and needs no more than the
 * five-minute default.
 */
export function personPacedRequests(
  stdin: { readonly isTTY?: boolean } = process.stdin,
  stdout: { readonly isTTY?: boolean } = process.stdout,
): { readonly expectedIdleMs?: number } {
  return stdin.isTTY === true && stdout.isTTY === true ? { expectedIdleMs: PERSON_PAUSE_MS } : {};
}
