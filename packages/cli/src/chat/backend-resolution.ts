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
import { resolveModelSelection } from "../providers/resolve-selection.js";
import { catalogBackedRegistry } from "../providers/catalog-registry.js";
import { CONNECT_VENDORS, VENDOR_PROFILES, defaultModelForVendor, defaultModelLimits, isCodexBackend, vendorEnvApiKey, vendorsByEnvKey } from "../connect/backend.js";
import { canonicalizeModelAlias } from "../connect/model-aliases.js";
import { isCodexSupportedModel } from "../connect/codex-models.js";
import { catalogModelIdsForVendor } from "../connect/models-dev.js";
import { isUnusedClaudeToken, type ConnectCredential, type ConnectVendor } from "../connect/store.js";
import { profileConnectStore } from "./profiles.js";
import {
  chatProviderBackendId,
  chatProviderVendor,
} from "./provider-catalog.js";
import { resolveCustomProviderBackend } from "./custom-providers.js";
import { createGatewayChatProvider, resolveGatewayModelId } from "./gateway-billed-cost.js";
import { gatewayCompletionsBaseUrl, loadGatewayAuth } from "../gateway-auth-store.js";
import {
  CLAUDE_CODE_BACKEND,
  resolveClaudeCodeChatBackend,
} from "./claude-code-backend.js";
import {
  resolveVertexChatBackend,
  vertexCredentialPresent,
} from "./vertex-backend.js";
import { resolveVertexServiceAccount } from "../connect/vertex-service-account.js";
import type { ChatConfig } from "./config.js";
import { userModelForBackend } from "./config-model-choice.js";
import { isPassthroughProvider } from "./passthrough-providers.js";
import { billingChangeNotice, defaultModelNotice, gatewayDefaultModelNotice } from "./default-model-notice.js"; import { resolveDefaultConnectBackend, resolveGatewayDefault } from "./previous-default-model.js";
import type { ChatCommandIo } from "./types.js";
import { hasFlag, valueAfter } from "./utils.js";

export type ChatBackendResolution =
  | {
      readonly ok: true;
      readonly provider: ModelProvider;
      readonly model?: string;
      /** The backend chosen when none was named and the provider carries no route that names it. */
      readonly impliedBackend?: string;
      /** Real vendor or gateway identifier whose credentials back this resolved provider (e.g. `"gateway"`, `"mistral"`). */
      readonly resolvedCredentialVendor?: string; /** The home where its saved key was looked for (key-homes.ts). */ readonly credentialHome?: string; /** Set when `--model <provider>/<model>` named the route: a rebuild in this session names it again. */ readonly modelRoute?: ChatModelRoute; /** `--model` named no route for a key but this sign-in: the chat is the one that `--backend <impliedBackend>` starts. */ readonly foundSignIn?: true; readonly loginMethod?: ManagedLoginMethod;
      /** Set when NO backend was requested anywhere (flag/config) and chat fell back to the offline echo provider. */
      readonly keylessFallback?: true; /** Where the chat runs when no `--backend` says so: a provider, or `<provider>/<endpoint>` for a route that `/model` can not bind again. */ readonly route?: string;
      /** `model` is one Omega chose in place of the one in the settings, which the model rules don't permit. */
      readonly savedModelReplaced?: true;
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
export function firstEnvKeyVendor(env: NodeJS.ProcessEnv, leftOut?: ReadonlySet<string>): ConnectVendor | undefined {
  return vendorsByEnvKey(env).find((vendor) =>
    VENDOR_PROFILES[vendor].keyless !== true && leftOut?.has(vendor) !== true && vendorEnvApiKey(vendor, env) !== undefined);
}

/**
 * The refusal for script launches (a prompt argument or `--json`), which must not return an echo a script can mistake
 * for model output: they fail before the prompt is sent and leave this guidance on stderr.
 */
export const KEYLESS_FALLBACK_SCRIPT_NOTICE =
  "No model is connected, so this non-interactive run was not sent. Connect one with `omega login <vendor> --api-key`, then run `omega chat --backend <vendor>`.";

/** The refusal for `--model <id>` when no backend is named or configured, so the model has nowhere to run. */
export function formatModelWithoutBackendMessage(model: string, env?: NodeJS.ProcessEnv): string { const named = env !== undefined && addedProviderChoices(model, env)?.listsModel === true ? undefined : backendNamedIn(model);
  return named !== undefined ? `--model ${model} names no backend, and none is configured. Pass --backend ${named.backend} --model ${named.model}.` : addedProviderModelMessage(model, env) ?? (
    `--model ${model} names no backend, and none is configured. ` +
    `Pass --model <vendor>:${model} (for example --model openai:gpt-6-luna), or --backend <vendor> --model ${model}.`
  );
}

/**
 * The first vendor (in catalog order) with a credential in the active profile's Connect store, or
 * `undefined`. Read-only; an unreadable store (loose permissions, bad JSON) counts as none, so the
 * notice can only ever fall back to the generic one — it never fails the start.
 */
async function firstStoredVendor(env: NodeJS.ProcessEnv, permitted?: ReadonlySet<string>): Promise<ConnectVendor | undefined> {
  try {
    const config = await profileConnectStore(env).load();
    return CONNECT_VENDORS.find((vendor) => {
      const cred = config.credentials[vendor];
      return cred !== undefined && !isUnusedClaudeToken(vendor, cred.authMode) && permitted?.has(vendor) !== false;
    });
  } catch {
    return undefined;
  }
}

/** The refusal for the gateway backend (`--backend gateway`, or OMEGA_CHAT_LIVE with no backend) when no endpoint is set. */
const GATEWAY_BASE_URL_MISSING =
  "The gateway backend needs an OpenAI-compatible endpoint: set OMEGA_MODEL_BASE_URL (and OMEGA_MODEL, " +
  "OMEGA_MODEL_API_KEY), or choose another backend with --backend.";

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
  const match = message.match(/Unknown model "[^"]+" for provider "[^"]+"(?: \(the shorthand "[^"]+" names it\))?/u);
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
  const sourceEnv = VERTEX_CREDENTIAL_ENV_KEYS.find((name) => env[name]?.trim()) ?? VERTEX_CREDENTIAL_ENV_KEYS[0];
  const key = resolveVertexServiceAccount(resolveVertexCredentialsPath(env) ?? "");
  const project = env.GOOGLE_CLOUD_PROJECT?.trim() || (key.ok ? key.projectId : undefined) || "unknown";
  return (
    `omega: no --backend given, so chat is using Vertex AI (${model}) because ${sourceEnv} is set; ` +
    `this bills Google Cloud project "${project}". Pass --backend echo to stay offline.`
  );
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

/** Map OMEGA_GATEWAY_URL onto AGENTCC_BASE_URL when AGENTCC_BASE_URL is unset so one-key routing honors both. */
function withOneKeyGatewayUrl(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env["AGENTCC_BASE_URL"]?.trim()) return env;
  const gwUrl = env["OMEGA_GATEWAY_URL"]?.trim();
  if (!gwUrl) return env;
  return { ...env, AGENTCC_BASE_URL: gatewayCompletionsBaseUrl(gwUrl) };
}

/** The gateway's model for a start that names none. An interactive chat says once that it is another one than before. */
function gatewayDefault(
  env: NodeJS.ProcessEnv,
  onNotice: ((line: string) => void) | undefined,
  build: (model: string, window?: number) => ModelProvider
) {
  // The prompt its list price covers, unless the person set a window in OMEGA_CONTEXT_WINDOW or, in `build`, in the config.
  const window = (model: string) => ownEnvValue(env, "OMEGA_CONTEXT_WINDOW")?.trim() ? undefined : defaultModelLimits("gateway", model).inputTokens?.value;
  let told = false; // One line is enough when the start says why it does not use the default.
  const notice = (line: string) => { told = true; (onNotice ?? writeStderrNotice)(line); };
  const chosen = resolveGatewayDefault(env, notice, (model) => build(model, window(model)));
  const line = onNotice === undefined ? undefined : gatewayDefaultModelNotice(chosen.model, env);
  if (line !== undefined && !told) onNotice!(line);
  return chosen;
}

type ChatModelStallTimeoutOptions = Readonly<Pick<ChatConfig, "firstByteTimeoutMs" | "streamIdleTimeoutMs">>;

function modelStallTimeoutOptions(config: ChatConfig | undefined): ChatModelStallTimeoutOptions {
  return {
    ...(config?.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: config.firstByteTimeoutMs } : {}),
    ...(config?.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: config.streamIdleTimeoutMs } : {})
  };
}

function tryCreateOneKeyGatewayProvider(
  modelSpec: string,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch | undefined,
  providerOptions: ChatModelStallTimeoutOptions & ModelRetryOption = {}
): ModelProvider | undefined {
  const oneKeyEnv = withOneKeyGatewayUrl(env);
  if (!resolveOneKeyGateway(oneKeyEnv).configured) return undefined;
  try {
    const provider = createProviderFromModel(modelSpec, {
      env: oneKeyEnv,
      ...providerOptions,
      ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {})
    });
    // Core takes a key of the vendor's own before the one key. Then that key pays, and the lines and rules go by it.
    if (describeModelRoute(modelSpec, { env: oneKeyEnv }).billing !== undefined) return provider;
    const vendor = modelSpec.slice(0, modelSpec.indexOf(":"));
    return withProviderCredential(provider, { vendor, source: "env", authMode: "apiKey", place: "env", held: async () => true });
  } catch {
    return undefined;
  }
}

async function resolveChatBackendRoute(
  io: ChatCommandIo,
  launchArgs: readonly string[],
  options?: { readonly config?: ChatConfig; readonly keylessScriptRefusal?: boolean; readonly chatTurns?: boolean; /** Where one-line notices go in an interactive chat (default: stderr). */ readonly onNotice?: (line: string) => void }, // chatTurns: the chat itself asks
): Promise<ChatBackendResolution> {
  if (io.provider !== undefined) {
    return { ok: true, provider: io.provider };
  }
  await dropRefusedEnvKeys(io.env ?? process.env);
  const stallOptions = modelStallTimeoutOptions(options?.config), args = addedProviderModelArgs(launchArgs, io.env ?? process.env);
  const backend = valueAfter(args, "--backend");
  const rawRequestedModel = valueAfter(args, "--model");
  const autoModelRequested = rawRequestedModel?.trim().toLowerCase() === "auto";
  const requestedModel = autoModelRequested || rawRequestedModel === undefined ? undefined : modelIdAfterRepeatedBackend(backend, rawRequestedModel);

  // Explicit `futureagi:<catalogue-id>` model spec routes through the Future AGI one-key gateway.
  if (backend === undefined && requestedModel !== undefined && /^futureagi:/iu.test(requestedModel.trim())) {
    const env = io.env ?? process.env;
    const oneKeyEnv = withOneKeyGatewayUrl(env);
    const oneKey = resolveOneKeyGateway(oneKeyEnv);
    if (oneKey.configured) {
      const spec = requestedModel.trim();
      const modelId = spec.slice("futureagi:".length);
      const provider = createProviderFromModel(spec, {
        env: oneKeyEnv,
        ...stallOptions, ...modelRetryOption(resolveExplicitMaxRetries(args), env),
        ...(io.fetch !== undefined ? { fetch: io.fetch } : {})
      });
      return { ok: true, provider, model: modelId, impliedBackend: "gateway", resolvedCredentialVendor: "gateway", route: ONE_KEY_ROUTE };
    }
  }

  const anotherWay = startsAnotherWayRefusal(args, io.env ?? process.env); if (anotherWay !== undefined) return { ok: false, message: anotherWay };
  // When logged in to Future AGI AI Gateway (`~/.omega/auth.json`) and no explicit `--backend`
  // flag overrode it, automatically route through the AI Gateway (including provider-prefixed
  // Gateway model ids such as `anthropic/claude-opus-4-5` or `openai/gpt-4o-mini`).
  if (backend === undefined) {
    const env = io.env ?? process.env;
    const storedGateway = loadGatewayAuth(env);
    if (storedGateway !== undefined) {
      const named = requestedModel?.trim() || storedGateway.defaultModel || env.OMEGA_MODEL?.trim() || undefined;
      const effectiveEnv: NodeJS.ProcessEnv = {
        ...env,
        OMEGA_MODEL_BASE_URL: gatewayCompletionsBaseUrl(storedGateway.gatewayUrl),
        OMEGA_MODEL_API_KEY: storedGateway.accessToken,
        ...(named !== undefined ? { OMEGA_MODEL: named } : {})
      };
      const model = resolveGatewayModelId(effectiveEnv, requestedModel);
      const maxRetries = resolveExplicitMaxRetries(args);
      const gatewayContextWindow = options?.config?.gateway?.contextWindow;
      const build = (id: string, window?: number) => withProviderCredential(createGatewayChatProvider(effectiveEnv, id, { maxRetries, futureAgi: true, ...stallOptions, ...(io.fetch !== undefined ? { fetch: io.fetch } : {}), contextWindow: gatewayContextWindow ?? window }), gatewayCredential(storedGateway, env));
      return { ok: true, ...(named !== undefined ? { provider: build(model), model } : gatewayDefault(effectiveEnv, options?.onNotice, build)), resolvedCredentialVendor: "gateway", route: env.OMEGA_MODEL_BASE_URL?.trim() ? "gateway/sign-in" : "gateway" };
    }
  }
  const slashed = slashedShortName(requestedModel, args); if (slashed !== undefined) return await resolveChatBackendRoute(io, slashed, options);
  // CANONICAL SELECTION: `--model <provider>/[<endpoint>/]<model>` names a route outright and is
  // resolved through the registry + the multi-account credential store, so the returned provider
  // carries its resolved capabilities. A BARE `--model <id>` is untouched: it keeps resolving
  // against `--backend` exactly as it always has, which is the overwhelmingly common case.
  const canonical =
    requestedModel !== undefined
      ? await resolveCanonicalModelSelection(requestedModel, io, backend, stallOptions, resolveExplicitMaxRetries(args))
      : undefined;
  const noticeBillingChange = (vendor: ConnectVendor, provider: ModelProvider): void => {
    if (options?.chatTurns !== true) return;
    const env = io.env ?? process.env;
    const credential = providerCredential(provider);
    if (credential?.authMode !== "oauth" && !vendorBillsRequests(vendor, env)) return; // the vendor bills nothing there
    const line = billingChangeNotice(vendor, credential, options.onNotice !== undefined, env);
    if (line !== undefined) writeStderrNotice(line);
  };
  const signIn = await typedSignIn(modelForSignIn(requestedModel, canonical), backend, io, stallOptions, options?.onNotice);
  if (signIn !== undefined) {
    noticeBillingChange(chatProviderVendor(signIn.impliedBackend)!, signIn.provider);
    return signIn;
  }
  if (canonical !== undefined) {
    const named = canonical.ok ? chatProviderVendor(canonical.resolvedCredentialVendor) : undefined;
    const signInLine = canonical.ok ? await keyBeforeSignInLine(named, canonical.provider, canonical.model!, io.env ?? process.env, options) : undefined;
    if (signInLine !== undefined) (options?.onNotice ?? writeStderrNotice)(signInLine);
    else if (canonical.ok && named !== undefined) noticeBillingChange(named, canonical.provider);
    return canonical.ok ? { ...canonical, modelRoute: { named: requestedModel!, modelId: canonical.model! } } : canonical;
  }

  const vendor = chatProviderVendor(backend);
  if (vendor !== undefined) {
    const noticeDefaultModel = (used: string, authMode?: ConnectCredential["authMode"]): void => {
      const notice = defaultModelNotice({
        config: options?.config, vendor, requested: requestedModel, used, standard: defaultModelForVendor(vendor, authMode),
        interactive: options?.onNotice !== undefined, env: io.env ?? process.env
      });
      if (notice !== undefined) (options?.onNotice ?? writeStderrNotice)(notice);
    };
    // W3-14 — resolve the model credential from the ACTIVE profile's isolated store. For the default
    // profile this is the base connect store (unchanged); for a named tenant it is that tenant's own
    // `connect.json`, so one profile's run can never pick up another profile's key.
    const resolution = await resolveDefaultConnectBackend({
      vendor,
      store: profileConnectStore(io.env ?? process.env),
      ...(requestedModel !== undefined ? { model: requestedModel } : {}),
      ...(io.env !== undefined ? { env: io.env } : {}), totalTimeoutMs: clientModelTotalTimeoutMs(undefined, io.env ?? process.env), ...stallOptions, onKeyInsteadOfSignIn: options?.onNotice ?? writeStderrNotice,
    }, options?.onNotice ?? writeStderrNotice);
    if (resolution.ok && requestedModel !== undefined && !namesTheDefault(vendor, requestedModel)) {
      // A bare `--model <id>` typo silently ran on the provider's default model — refuse legibly
      // when the catalog knows this provider's model set (unknown-provider catalogs skip: a custom
      // or self-hosted endpoint can serve names we have never heard of). Checks the id Connect runs, a
      // shorthand resolved (`fable` is claude-fable-5-2), bare or prefixed (`openai/gpt-5-nano`).
      const backed = await catalogBackedRegistry({ env: io.env ?? process.env });
      const registry = backed.registry;
      const providerId = registry.providerId(vendor);
      const registryIds = providerId !== undefined ? registry.listModelIds(providerId) : [];
      // The registry alone is builtin-only on a fresh install (no models.dev cache yet), which for
      // openai is 13 ids. When the registry knows the provider, also accept every id `omega models`
      // lists from the bundled snapshot. A provider the registry knows nothing about stays unvalidated.
      const known = registryIds.length > 0 ? [...registryIds, ...catalogModelIdsForVendor(vendor)] : registryIds;
      // The ChatGPT-account Codex backend serves slugs models.dev never lists (`gpt-6-luna`), so
      // on that backend its own model list decides, not the catalog.
      const codexModel =
        isCodexBackend(vendor, resolution.authMode) && isCodexSupportedModel(resolution.model, io.env ?? process.env);
      // Only a fetched catalog may refuse: with no cache the registry is the small builtin list, which
      // is not the vendor's model set, and gating on it refused models the vendor still serves
      // (gpt-4o-mini, gemini-2.5-flash).
      if (
        !codexModel &&
        backed.source === "catalog" &&
        known.length > 0 &&
        !isPassthroughProvider(providerId ?? vendor) && (isCodexBackend(vendor, resolution.authMode) || !hasOwnModelNames(vendor, io.env ?? process.env)) &&
        !known.some((id) => id === resolution.model || id.endsWith(`/${resolution.model}`))
      ) {
        return {
          ok: false,
          message: catalogMissMessage(requestedModel, resolution.model, providerId ?? vendor)
        };
      }
    }
    if (!resolution.ok) {
      // One-key gateway fallback (AGENTCC_API_KEY): when the vendor has no credential of its own,
      // build the provider via @omega/core's one-key gateway route (exact SDK parity).
      const env = io.env ?? process.env;
      const effectiveModel = canonicalizeModelAlias(
        vendor,
        requestedModel ?? (env[VENDOR_PROFILES[vendor].modelEnv]?.trim() || defaultModelForVendor(vendor))
      );
      const oneKeyProvider = tryCreateOneKeyGatewayProvider(`${vendor}:${effectiveModel}`, env, io.fetch, { ...stallOptions, ...modelRetryOption(resolveExplicitMaxRetries(args), env) });
      if (oneKeyProvider !== undefined) {
        noticeDefaultModel(effectiveModel);
        return { ok: true, provider: oneKeyProvider, model: effectiveModel, resolvedCredentialVendor: vendor, credentialHome: keyHomes(env).own, route: ONE_KEY_ROUTE };
      }
      return { ok: false, message: resolution.reason };
    }
    noticeDefaultModel(resolution.model, resolution.authMode);
    noticeBillingChange(vendor, resolution.provider);
    return { ok: true, provider: resolution.provider, model: resolution.model, resolvedCredentialVendor: vendor, credentialHome: keyHomes(io.env ?? process.env).own };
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
  const houseFallback = backend === undefined && vertexCredentialPresent(io.env ?? process.env) && backendNamedIn(requestedModel ?? "") === undefined;
  if (houseFallback) {
    const resolution = await resolveVertexChatBackend({
      env: io.env ?? process.env, totalTimeoutMs: clientModelTotalTimeoutMs(undefined, io.env ?? process.env), ...stallOptions,
      ...(requestedModel !== undefined ? { model: requestedModel } : {}),
      ...(io.fetch !== undefined ? { fetch: io.fetch } : {})
    });
    // A credential that is present but unreadable falls THROUGH to the ordinary path rather than failing
    // the start: the operator gets the normal remediation for whatever they actually configured.
    if (resolution.ok) {
      writeStderrNotice(vertexHouseDefaultNotice(io.env ?? process.env, resolution.model));
      return { ok: true, provider: resolution.provider, model: resolution.model, impliedBackend: "vertex", resolvedCredentialVendor: "vertex", credentialHome: keyHomeOf("vertex", keyHomes(io.env ?? process.env)), route: "vertex" };
    }
  }

  const backendId = chatProviderBackendId(backend);
  if (backendId === "gateway" || liveGatewayRequested(io.env, backend)) {
    const gatewayEnv = io.env ?? process.env;
    const storedGateway = !gatewayEnv.OMEGA_MODEL_BASE_URL?.trim() ? loadGatewayAuth(gatewayEnv) : undefined;
    const oneKeyEnv = withOneKeyGatewayUrl(gatewayEnv);
    const oneKey = !gatewayEnv.OMEGA_MODEL_BASE_URL?.trim() && storedGateway === undefined
      ? resolveOneKeyGateway(oneKeyEnv)
      : undefined;
    if (!gatewayEnv.OMEGA_MODEL_BASE_URL?.trim() && storedGateway === undefined && !oneKey?.configured) {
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
              : {})
          }
        : oneKey?.configured && oneKey.baseUrl !== undefined
          ? {
              ...gatewayEnv,
              OMEGA_MODEL_BASE_URL: oneKey.baseUrl,
              OMEGA_MODEL_API_KEY: gatewayEnv["AGENTCC_API_KEY"]!.trim()
            }
          : gatewayEnv;
    // `--model` and OMEGA_MODEL go through the one resolver, so both send the same id, and the header shows it.
    const model = resolveGatewayModelId(effectiveEnv, normalizedRequestedModel);
    const maxRetries = resolveExplicitMaxRetries(args);
    const gatewayContextWindow = options?.config?.gateway?.contextWindow;
    const build = (id: string, window?: number) => withProviderCredential(createGatewayChatProvider(effectiveEnv, id, {
      maxRetries, futureAgi: effectiveEnv !== gatewayEnv,
      ...stallOptions,
      ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
      contextWindow: gatewayContextWindow ?? window
    }), gatewayCredential(storedGateway, gatewayEnv));
    const unnamed = oneKey?.configured === true && !effectiveEnv.OMEGA_MODEL?.trim() && !normalizedRequestedModel;
    return {
      ok: true,
      ...(unnamed ? gatewayDefault(effectiveEnv, options?.onNotice, build) : { provider: build(model), model }),
      resolvedCredentialVendor: "gateway", route: oneKey?.configured ? ONE_KEY_ROUTE : "gateway"
    }; // priced at what the gateway billed, not by name
  }
  if (backendId === "vertex") {
    const resolution = await resolveVertexChatBackend({
      env: io.env ?? process.env, totalTimeoutMs: clientModelTotalTimeoutMs(undefined, io.env ?? process.env), ...stallOptions,
      ...(requestedModel !== undefined ? { model: requestedModel } : {}),
      ...(io.fetch !== undefined ? { fetch: io.fetch } : {})
    });
    return resolution.ok
      ? { ok: true, provider: resolution.provider, model: resolution.model, credentialHome: keyHomeOf("vertex", keyHomes(io.env ?? process.env)) }
      : { ok: false, message: resolution.reason };
  }
  if (backendId === CLAUDE_CODE_BACKEND) {
    const resolution = await resolveClaudeCodeChatBackend({
      env: io.env ?? process.env,
      cwd: io.workspace ?? process.cwd(),
      totalTimeoutMs: clientModelTotalTimeoutMs(undefined, io.env ?? process.env),
      ...(requestedModel !== undefined ? { model: requestedModel } : {}),
      // The settings' model comes as `--model` too. Nobody typed that one, so model rules can replace it.
      ...(requestedModel !== undefined && [options?.config?.model, options?.config && userModelForBackend(options.config, backend)].includes(requestedModel) ? { savedModel: true } : {})
    });
    if (resolution.ok && resolution.notice !== undefined) (options?.onNotice ?? writeStderrNotice)(resolution.notice);
    return resolution.ok
      ? { ok: true, provider: resolution.provider, model: resolution.model, ...(resolution.notice !== undefined ? { savedModelReplaced: true } : {}) }
      : { ok: false, message: resolution.reason };
  }
  if (backendId === "echo") {
    // `backend` is only undefined when neither the CLI flag nor project config named a backend —
    // the silent keyless fallback. A bare echo model alias is also an explicit offline choice.
    const explicitEchoModel = requestedModel !== undefined && chatProviderBackendId(requestedModel, "") === "echo";
    if (backend === undefined && !explicitEchoModel) {
      if (autoModelRequested) {
        const env = io.env ?? process.env; const own = await personAutoChoice(env); const local = await localAutoVendor(env, own.refused);
        const { saved, envKey } = local !== undefined ? { saved: [local], envKey: undefined } : await autoStartVendors(env, own, options?.onNotice ?? writeStderrNotice);
        let failure: string | undefined;
        for (const autoVendor of envKey !== undefined ? [...saved, envKey] : saved) {
          const autoResolution = await resolveDefaultConnectBackend({
            vendor: autoVendor,
            store: profileConnectStore(io.env ?? process.env),
            ...(io.env !== undefined ? { env: io.env } : {}),
            totalTimeoutMs: clientModelTotalTimeoutMs(undefined, io.env ?? process.env),
            ...stallOptions, onKeyInsteadOfSignIn: options?.onNotice ?? writeStderrNotice,
          }, options?.onNotice ?? writeStderrNotice).catch((error: unknown) => { if (own.saved.size === 0) throw error; return { ok: false as const, reason: error instanceof Error ? error.message : String(error) }; });
          if (autoResolution.ok) {
            noticeBillingChange(autoVendor, autoResolution.provider);
            return { ok: true, provider: autoResolution.provider, model: autoResolution.model, resolvedCredentialVendor: autoVendor, credentialHome: keyHomes(io.env ?? process.env).own, route: autoVendor };
          }
          failure ??= `--model auto could not use configured vendor "${autoVendor}": ${autoResolution.reason}`;
        }
        if (failure !== undefined) return { ok: false, message: failure };
        // A provider the person added is named with the flags that use it.
        const added = own.refused.size === 0 ? addedProviderAutoMessage(io.env ?? process.env) : undefined;
        // A person's chat goes on below as without `--model auto`: it starts with no model and leads into setup.
        if (added !== undefined || !personAtTerminal(io, hasFlag(args, "--json"))) {
          return { ok: false, message: added ?? (own.refused.size > 0 ? AUTO_MODEL_REFUSED_KEYS : AUTO_MODEL_NOTHING_CONNECTED) };
        }
      }
      // A model the operator NAMED never runs on echo: with no backend to send it to, `--model gpt-4o-mini`
      // answered "Echo: …" and exited 0, so a script could not tell it had not reached a model.
      if (requestedModel !== undefined && chatProviderBackendId(requestedModel, "") !== "echo") {
        return { ok: false, message: formatModelWithoutBackendMessage(requestedModel, io.env ?? process.env) };
      }
      const stored = await firstStoredVendor(io.env ?? process.env);
      const envKey = stored === undefined ? firstEnvKeyVendor(io.env ?? process.env) : undefined;
      const envKeyVar = envKey !== undefined ? vendorEnvApiKey(envKey, io.env ?? process.env)?.envVar : undefined;
      const refusal = keylessScriptRefusal(io, args, options?.keylessScriptRefusal, requestedModel, stored ?? envKey, stored === undefined ? addedProviderHint("", io.env ?? process.env) : undefined);
      if (refusal !== undefined) return { ok: false, message: refusal };
      const notice =
        stored !== undefined
          ? storedCredentialFallbackNotice(stored)
          : addedProviderEchoNotice(io.env ?? process.env) ?? (envKey !== undefined
            ? envKeyFallbackNotice(envKey, envKeyVar)
            : KEYLESS_FALLBACK_NOTICE);
      return { ok: true, provider: keylessFallbackEchoProvider(notice), keylessFallback: true };
    }
    return { ok: true, provider: new EchoModelProvider() };
  }

  const custom = await resolveCustomProviderBackend({
    vendor: backendId,
    ...(requestedModel !== undefined ? { model: requestedModel } : {}),
    ...(io.env !== undefined ? { env: io.env } : {}), totalTimeoutMs: clientModelTotalTimeoutMs(undefined, io.env ?? process.env), ...stallOptions,
    ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
  });
  if (custom.ok) return { ok: true, provider: custom.provider, model: custom.model, resolvedCredentialVendor: backendId };
  // Bedrock is @omega/core's own route (chat/bedrock-backend.ts); a custom provider named bedrock wins above.
  // No `model`: the provider registers as `bedrock:<id>`, so a caller that names the agent's model takes `provider.id`.
  const bedrock = builtInBedrock({
    backend: backendId, refusal: custom.reason, model: requestedModel, env: io.env ?? process.env,
    maxRetries: resolveExplicitMaxRetries(args), chatTurns: options?.chatTurns === true,
    ...stallOptions, fetch: io.fetch,
    warn: (line) => (io.stderr ?? process.stderr).write(line),
  });
  if (bedrock !== undefined) {
    return "provider" in bedrock ? { ok: true, provider: bedrock.provider } : { ok: false, message: bedrock.reason };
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
  stallOptions: ChatModelStallTimeoutOptions, maxRetries: number | undefined, keyHome?: string,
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
    const backendProviderId = registry.providerId(requestedVendor.toLowerCase()) ?? requestedVendor.toLowerCase();
    if (backendProviderId !== parsed.ref.providerId) {
      return undefined;
    }
  }
  const homes = keyHomes(env), credentialHome = env.OMEGA_PROVIDERS_FILE?.trim() ? homes.base : keyHome ?? keyHomeOf(parsed.ref.providerId, homes);
  const home = env.OMEGA_PROVIDERS_FILE?.trim() ? {} : { dir: credentialHome }, accounts = new OmegaProviderStore({ env, ...home });
  const resolution = await resolveModelSelection({
    selection: { ref: withWholeModelId(parsed.ref, registry) },
    registry,
    store: accounts, signIn: async (account, material) => await accountSignIn(account, material, { accounts, connect: new OmegaConnectStore({ env, ...home }) }, { env, ...(io.fetch !== undefined ? { fetch: io.fetch } : {}) }),
    env,
    ...stallOptions,
    ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
  });
  if (!resolution.ok) {
    const oneKeyProvider = resolution.code === "endpoint_not_configured" ? undefined : tryCreateOneKeyGatewayProvider(
      `${parsed.ref.providerId}:${parsed.ref.modelId}`,
      env,
      io.fetch,
      { ...stallOptions, ...modelRetryOption(maxRetries, env) }
    );
    if (oneKeyProvider !== undefined) {
      return {
        ok: true,
        provider: oneKeyProvider,
        model: parsed.ref.modelId,
        impliedBackend: parsed.ref.providerId,
        resolvedCredentialVendor: parsed.ref.providerId, credentialHome, loginMethod: "gateway", route: ONE_KEY_ROUTE
      };
    }
    return { ok: false, message: `${resolution.code}: ${resolution.message}` };
  }
  return {
    ok: true,
    provider: resolution.provider,
    model: resolution.route.ref.modelId,
    resolvedCredentialVendor: parsed.ref.providerId, credentialHome, ...(backend === undefined ? { route: canonicalRoute(parsed.ref) } : {}),
    loginMethod: resolution.credentialSource === "keyless" ? "custom" : resolution.account?.authMethod.includes("oauth") === true ? "oauth-browser" : "api-key",
  };
}

function liveGatewayRequested(env: NodeJS.ProcessEnv | undefined, backend: string | undefined): boolean {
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
 * the shorthand typed (`--backend anthropic --model fable` with a catalog that lacks claude-fable-5-2).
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
  configuredVendor: ConnectVendor | undefined, addedHint?: string,
): string | undefined {
  if (refuse !== true || requestedModel !== undefined) return undefined;
  if (io.oneShot !== true && !hasFlag(args, "--json")) return undefined;
  return addedHint !== undefined ? `No backend was selected, so this non-interactive run was not sent. ${addedHint}` : configuredVendor === undefined
    ? KEYLESS_FALLBACK_SCRIPT_NOTICE
    : `No backend was selected, so this non-interactive run was not sent. Run \`omega chat --backend ${configuredVendor}\` to use the configured credential.`;
}

/** True for the implicit-echo refusal used by one-shot and JSON launches. */
export function isKeylessFallbackRefusal(message: string): boolean {
  return message.startsWith("No model is connected, so this non-interactive run was not sent.")
    || message.startsWith("No backend was selected, so this non-interactive run was not sent.");
}

/** `--backend openrouter --model openrouter:openrouter/free`: the model without the backend's name before the colon. */
function modelIdAfterRepeatedBackend(backend: string | undefined, typed: string): string {
  return /^[^/]*:/u.test(typed) ? modelIdTypedForBackend(backend, typed) ?? typed : typed;
}

// Imported last (imports are hoisted) so the line numbers above stay put.
import { clientModelTotalTimeoutMs } from "../model-total-timeout.js";
import { modelIdTypedForBackend, withWholeModelId } from "../providers/typed-model-id.js";
import { modelRetryOption, resolveExplicitMaxRetries, type ModelRetryOption } from "./retry-policy.js";
import { bedrockModelNamed, builtInBedrock } from "./bedrock-backend.js";
import { addedProviderChoices, addedProviderHint, addedProviderModelArgs, declinedKeyNote } from "./added-provider-model.js"; import { shellWord } from "../deploy-pasteable.js";

/** {@link formatModelWithoutBackendMessage} for someone who added a provider: it is named, with the flags that use it. */
function addedProviderModelMessage(model: string, env: NodeJS.ProcessEnv | undefined): string | undefined {
  const choices = env !== undefined ? addedProviderChoices(model, env) : undefined;
  if (choices === undefined) return undefined;
  const have = choices.listsModel ? `Listed by: ${choices.ids.join(", ")}.` : `Providers you added: ${choices.ids.join(", ")}.`;
  return `--model ${model} names no backend, and none is selected. ${have} Pass --backend ${shellWord(choices.ids[0]!)} --model ${model}.${choices.declinedKey === undefined ? "" : ` ${declinedKeyNote(choices.ids[0]!, choices.declinedKey)}.`}`;
}

/** The refusal for `--model auto` when the only providers are ones the user added. */
function addedProviderAutoMessage(env: NodeJS.ProcessEnv): string | undefined {
  const hint = addedProviderHint(" --model auto", env);
  return hint !== undefined ? `--model auto names no backend, and none is selected. ${hint}` : undefined;
}

/** The offline echo's notice when a provider was added and no backend was given. */
function addedProviderEchoNotice(env: NodeJS.ProcessEnv): string | undefined {
  const hint = addedProviderHint("", env);
  return hint !== undefined ? `Using offline echo (no --backend given). ${hint}` : undefined;
}
import { dropRefusedEnvKeys, personAtTerminal, personAutoChoice, storedChatVendors, type PersonAutoChoice } from "./unnamed-model.js";
import { hasOwnModelNames, vendorBillsRequests } from "../connect/own-address.js";
import { keyHomeOf, keyHomes } from "./key-homes.js";
import { gatewayCredential } from "./gateway-billed-cost.js";
import { loadManagedSettings, type ManagedLoginMethod } from "./managed-settings.js";
import { signInAllowedCandidates } from "../sign-in-policy.js";
import { providerCredential, withProviderCredential } from "../connect/provider-credential.js";

/** A route that `--model <provider>/<model>` named: the text as typed, and the model's own id in it. */
export interface ChatModelRoute {
  readonly named: string;
  readonly modelId: string;
}

/** The refusals for `--model auto` with nothing to choose from: nothing is set up, or only a key the person said no to. */
const AUTO_MODEL_NOTHING_CONNECTED =
  "--model auto requires a configured vendor, and none is connected. Run `omega login <vendor> --api-key` (or set a provider API key env var), or omit --model to use the offline echo fallback.";
const AUTO_MODEL_REFUSED_KEYS =
  "--model auto found only a key you said no to, and nothing else is saved, so nothing was sent. Connect a provider with `omega login <vendor> --api-key`, or name the one to use with --backend.";
/** The arguments with `openai/gpt` as `--backend openai --model gpt`, and `openai/gpt5` as the model it is: `openai/gpt-5`. */
function slashedShortName(model: string | undefined, args: readonly string[]): readonly string[] | undefined {
  const name = /^\s*openai\/(gpt|gpt5)\s*$/iu.exec(model ?? "")?.[1]?.toLowerCase();
  const backend = valueAfter(args, "--backend");
  if (name === undefined || (backend !== undefined && chatProviderVendor(backend) !== "openai")) return undefined;
  const sent = name === "gpt" ? "gpt" : "openai/gpt-5";
  const named = args.map((arg, index) => (args[index - 1] === "--model" ? sent : arg.replace(/^--model=.*$/su, `--model=${sent}`)));
  return name === "gpt" && backend === undefined ? [...named, "--backend", "openai"] : named;
}
import { namesTheDefault } from "../connect/model-aliases.js";

/**
 * The model text to look for a ChatGPT sign-in with: as typed when no key was found for it, and for `openai/codex/<model>`, which
 * names the sign-in, so that the one code that renews it and saves it with its account does so.
 */
function modelForSignIn(named: string | undefined, resolved: ChatBackendResolution | undefined): string | undefined {
  if (resolved?.ok === true) return resolved.provider.route?.endpointId === "codex" ? `openai/${resolved.model}` : undefined;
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
  return await resolveTypedSignIn(named, backend, { env, ...(io.fetch !== undefined ? { fetch: io.fetch } : {}), totalTimeoutMs: clientModelTotalTimeoutMs(undefined, env), ...timeouts }, onNotice ?? writeStderrNotice);
}
import { keyBeforeSignInLine, resolveTypedSignIn } from "./typed-sign-in.js";
import { accountSignIn } from "../connect/backend.js";
import { OmegaConnectStore } from "../connect/store.js";

/** The backend a typed `bedrock/<id>` or `vertex/<id>` means, and its model. Only `--backend` starts these two. */
export function backendNamedIn(model: string): { readonly backend: string; readonly model: string } | undefined {
  const bedrock = bedrockModelNamed(model), vertex = /^vertex\/(\S+)$/iu.exec(model)?.[1];
  if (bedrock !== undefined) return { backend: "bedrock", model: bedrock };
  return vertex !== undefined ? { backend: "vertex", model: vertex } : undefined;
}
import { startsAnotherWayRefusal } from "./config.js";

/** The providers `--model auto` tries at the start, in this order: the saved ones, then the one of a key variable. */
interface AutoStart {
  readonly saved: readonly ConnectVendor[];
  readonly envKey: ConnectVendor | undefined;
}

/**
 * Where `--model auto` starts: at the first saved provider, else at the first key variable. Under the company's sign-in rules at
 * the first one they permit. Then a key variable can come in although something is saved, which `say` tells. When the rules
 * permit nothing that is there, the usual choice stands and its refusal names the rule.
 */
async function autoStartVendors(env: NodeJS.ProcessEnv, own: PersonAutoChoice, say: (line: string) => void): Promise<AutoStart> {
  const start = async (permitted?: ReadonlySet<string>, keys?: ReadonlySet<string>): Promise<AutoStart> => {
    const stored = await firstStoredVendor(env, permitted);
    if (stored !== undefined) return { saved: [stored], envKey: undefined };
    // A key from `omega providers add` can not always start its provider (Azure needs its resource name too): then the next one is tried, and last a key variable.
    const saved = CONNECT_VENDORS.filter((vendor) => own.saved.has(vendor) && permitted?.has(vendor) !== false);
    const leftOut = CONNECT_VENDORS.filter((vendor) => keys?.has(vendor) === false);
    return { saved, envKey: firstEnvKeyVendor(env, new Set([...own.refused, ...saved, ...leftOut])) };
  };
  const usual = await start();
  const { auth } = loadManagedSettings(env).settings;
  if (auth === undefined) return usual;
  // The start of the chat checks the organization and says which one it wants. This question is only about the provider.
  const asked = { ...env, OMEGA_ORG_ID: auth.forceOrgId ?? auth.allowedOrgIds?.[0] };
  const permitted = (offers: readonly { vendor: ConnectVendor; authMode?: "oauth" | "apiKey" }[]): ReadonlySet<string> =>
    new Set(signInAllowedCandidates(offers.map((offer) => ({ ...offer, configured: true })), asked, undefined).map(({ vendor }) => vendor));
  const allowed = await start(
    permitted([...(await storedChatVendors(env))].map(([vendor, authMode]) => ({ vendor, authMode }))),
    permitted(CONNECT_VENDORS.map((vendor) => ({ vendor }))),
  );
  const { envKey } = allowed;
  if (allowed.saved.length > 0) return allowed;
  if (envKey === undefined) return usual;
  if (usual.saved.length > 0) {
    const label = VENDOR_PROFILES[envKey].label.replace(/ \(.*\)$/u, "");
    say(`The managed settings permit none of the saved providers, so Omega uses the key in ${vendorEnvApiKey(envKey, env)?.envVar}${vendorBillsRequests(envKey, env) ? `, and ${label} bills each request` : ""}.`);
  }
  return allowed;
}

/**
 * Where `--model auto` starts in local-only mode: the first saved provider, else the first set key variable, whose
 * requests stay on this machine and its private network. With none the usual choice stands, and its refusal says why.
 */
async function localAutoVendor(env: NodeJS.ProcessEnv, refused: ReadonlySet<string>): Promise<ConnectVendor | undefined> {
  if (!localOnlyEnabled(env)) return undefined;
  const saved = [...(await storedChatVendors(env))].find(([vendor, authMode]) => !localOnlyRefusesRoute(vendor, { authMode }, env));
  const elsewhere = CONNECT_VENDORS.filter((vendor) => localOnlyRefusesRoute(vendor, {}, env));
  return saved?.[0] ?? firstEnvKeyVendor(env, new Set([...refused, ...elsewhere]));
}
import { localOnlyEnabled } from "../local-only-rule.js";
import { localOnlyRefusesRoute } from "./route-address.js";

/** The Future AGI one-key gateway: its key and address do not bind another provider or model later. */
const ONE_KEY_ROUTE = "futureagi/gateway";

/** The provider of `--model <provider>/<model>`. A typed endpoint (`openai/codex/<model>` is the ChatGPT account) stays part of it. */
function canonicalRoute(ref: { readonly providerId: string; readonly endpointId?: string }): string {
  const vendor = chatProviderVendor(ref.providerId) ?? ref.providerId;
  return ref.endpointId === undefined ? vendor : `${vendor}/${ref.endpointId}`;
}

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
