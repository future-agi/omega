import { EchoModelProvider, createProviderFromModel, describeModelRoute, resolveOneKeyGateway } from "@omega/core";
import type {
  ModelProvider,
  OmegaAgent,
  ToolDefinition,
} from "@omega/core";
import {
  CONNECT_VENDORS,
  type ConnectBackendResolution,
  type ResolveConnectBackendOptions,
} from "../../connect/backend.js";
import { resolveConnectBackend } from "../../connect/spelled-backend.js";
import { OmegaConnectStore, type ConnectVendor } from "../../connect/store.js";
import { VENDOR_PROFILES } from "../../connect/vendor-metadata.js";
import { resolveAutoModelBackend, resolveDefaultConnectBackend, type AutoModelChoice } from "../previous-default-model.js"; import { defaultAtStart } from "../start-default-model.js";
import { chatAgent, chatToolsForProvider, type ChatOperatingEnvironment } from "../agent-runtime.js";
import {
  resolveCustomProviderBackend,
  type CustomProviderBackendResolution,
  type ResolveCustomProviderBackendOptions,
} from "../custom-providers.js";
import {
  CLAUDE_CODE_BACKEND,
  resolveClaudeCodeChatBackend,
  type ClaudeCodeChatBackendResolution,
  type ResolveClaudeCodeChatBackendOptions,
} from "../claude-code-backend.js";
import {
  resolveVertexChatBackend,
  type ResolveVertexChatBackendOptions,
  type VertexChatBackendResolution,
} from "../vertex-backend.js";
import { resolveBedrockModel } from "../bedrock-model-switch.js";
import { loadChatConfig } from "../config.js";
import { dropRefusedEnvKeys } from "../unnamed-model.js";
import { createGatewayChatProvider, gatewayCredential, resolveGatewayModelId } from "../gateway-billed-cost.js";
import { gatewayCompletionsBaseUrl, loadGatewayAuth } from "../../gateway-auth-store.js";
import type { ManagedLoginMethod } from "../managed-settings.js";
import { withProviderCredential } from "../../connect/provider-credential.js";
import { localOnlyRemoteRefusal } from "../../local-only-guard.js";
import { loadCustomProviders } from "../custom-providers.js";

export interface TuiResolvedProviderRebind {
  readonly vendor: string;
  readonly model: string;
  readonly providerId: string;
  readonly provider: ModelProvider;
  readonly source: "connect" | "custom" | "vertex" | "claude-code" | "builtin";
  readonly loginMethod?: ManagedLoginMethod;
  /** What to say when a key answers because the managed settings forbid the saved sign-in. */
  readonly keyInsteadOfSignIn?: string;
  /** The `--model <provider>/<model>` this route was built from; absent for every other route. */
  readonly modelRoute?: ChatModelRoute | undefined;
}

export type TuiProviderRebindResolution =
  | { readonly ok: true; readonly rebind: TuiResolvedProviderRebind }
  | { readonly ok: false; readonly reason: string };

export interface ResolveTuiConnectProviderRebindOptions {
  readonly vendor: string;
  readonly model: string;
  /**
   * The `--model <provider>/<model>` the session's route was started with, when the same route is built again (a key
   * changed). The provider's name then does not go out as part of the model's, and the credential is chosen as at the start.
   */
  readonly modelRoute?: ChatModelRoute | undefined;
  readonly workspaceRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** The home of the vendor's saved key (key-homes.ts), when it is not the one that `env` names. */
  readonly keyHome?: string;
  readonly fetch?: typeof fetch;
  /** The session's `--max-retries`, for a route that retries by itself (Bedrock). */
  readonly maxRetries?: number | undefined;
  readonly readCustomProviders?: (path: string) => string;
  readonly resolveBackend?: (options: ResolveConnectBackendOptions) => Promise<ConnectBackendResolution>;
  readonly resolveCustomBackend?: (options: ResolveCustomProviderBackendOptions) => Promise<CustomProviderBackendResolution>;
  readonly resolveVertexBackend?: (options: ResolveVertexChatBackendOptions) => Promise<VertexChatBackendResolution>;
  readonly resolveClaudeCodeBackend?: (options: ResolveClaudeCodeChatBackendOptions) => Promise<ClaudeCodeChatBackendResolution>;
  readonly cwd?: string;
  /** Set when nobody named `model`, the provider's default: where to say that the provider refused it for this account. */
  readonly onUnnamedNotice?: (line: string) => void;
  /** Set when `/model auto` chose `model`. */
  readonly autoChoice?: AutoModelChoice | undefined;
}

export interface ApplyTuiProviderRebindOptions {
  readonly rebind: TuiResolvedProviderRebind;
  readonly tools: readonly ToolDefinition[];
  /** Rebuild provider-sensitive built-ins while preserving MCP and platform tools. */
  readonly rebuildToolsForProvider?: (provider: ModelProvider) => readonly ToolDefinition[];
  readonly viewImageTool?: ToolDefinition;
  readonly getProjectInstructionText: () => string | undefined;
  /** Optional live session context for rebuilding an agent after a model switch. */
  readonly getEnvironment?: () => ChatOperatingEnvironment;
  readonly setModel: (model: string) => void;
  readonly setActiveProviderId: (providerId: string) => void;
  readonly setAgent: (agent: OmegaAgent) => void;
  readonly setLiveProvider: (provider: ModelProvider) => void;
  readonly setTools?: (tools: readonly ToolDefinition[]) => void;
  readonly registerProvider?: (provider: ModelProvider) => void;
  readonly registerAgent?: (agent: OmegaAgent) => void;
}

export interface AppliedTuiProviderRebind {
  readonly agent: OmegaAgent;
  readonly model: string;
  readonly providerId: string;
  readonly liveRebound: boolean;
}

export function isTuiConnectVendor(vendor: string): vendor is ConnectVendor {
  return (CONNECT_VENDORS as readonly string[]).includes(vendor);
}

/**
 * `vertex` is a local built-in like `echo`/`gateway` (see `chat/vertex-backend.ts`), not a
 * `ConnectVendor` — `isTuiConnectVendor` is correctly `false` for it. Without this check, a mid-
 * session switch to the house model — now the picker's first row (`onboarding-wizard.ts`
 * `houseProviderStatus`) — fell through to `resolveCustomProviderBackend` and failed closed with
 * "unknown custom provider: vertex", the same defect class BLOCKER 1 fixed at chat startup.
 */
export function isTuiVertexBackend(vendor: string): boolean {
  const normalized = vendor.trim().toLowerCase();
  return normalized === "vertex" || normalized === "vertex-ai" || normalized === "gcp-vertex";
}

export function isTuiClaudeCodeBackend(vendor: string): boolean {
  const normalized = vendor.trim().toLowerCase();
  return normalized === CLAUDE_CODE_BACKEND || normalized === "claude-sub" || normalized === "claude-subscription";
}

function withOneKeyGatewayUrl(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env["AGENTCC_BASE_URL"]?.trim()) return env;
  const gwUrl = env["OMEGA_GATEWAY_URL"]?.trim();
  if (!gwUrl) return env;
  return { ...env, AGENTCC_BASE_URL: gatewayCompletionsBaseUrl(gwUrl) };
}

export async function resolveTuiConnectProviderRebind(
  options: ResolveTuiConnectProviderRebindOptions,
): Promise<TuiProviderRebindResolution> {
  if (!isTuiConnectVendor(options.vendor)) {
    return {
      ok: false,
      reason: `provider is not a built-in Connect provider: ${options.vendor}`,
    };
  }
  let keyInstead: string | undefined;
  const request: ResolveConnectBackendOptions = {
    vendor: options.vendor,
    onKeyInsteadOfSignIn: (line) => {
      keyInstead = line;
    },
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.keyHome !== undefined ? { store: new OmegaConnectStore({ dir: options.keyHome }) } : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
  };
  const { defaultModel, modelEnv } = VENDOR_PROFILES[options.vendor];
  const unnamed = options.onUnnamedNotice !== undefined && (options.env ?? process.env)[modelEnv] === undefined &&
    [defaultModel, defaultAtStart(options.vendor, defaultModel, options.env ?? process.env)].includes(options.model);
  const resolved = unnamed
    ? await resolveDefaultConnectBackend(request, options.onUnnamedNotice!)
    : options.autoChoice !== undefined && options.resolveBackend === undefined
      ? await resolveAutoModelBackend({ ...request, model: options.model }, options.autoChoice)
      : await (options.resolveBackend ?? resolveConnectBackend)({ ...request, model: options.model });
  if (!resolved.ok) {
    const env = options.env ?? process.env;
    const oneKeyEnv = withOneKeyGatewayUrl(env);
    if (options.resolveBackend === undefined && resolveOneKeyGateway(oneKeyEnv).configured) {
      const model = options.autoChoice?.before ?? options.model; // the gateway is asked for the same model as before
      try {
        const provider = createProviderFromModel(`${options.vendor}:${model}`, {
          env: oneKeyEnv,
          ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
        });
        return {
          ok: true,
          rebind: {
            vendor: options.vendor,
            model,
            providerId: provider.id,
            provider,
            source: "connect",
            // Core takes a key of the vendor's own before the one key.
            loginMethod:
              describeModelRoute(`${options.vendor}:${options.model}`, { env: oneKeyEnv }).billing === undefined ? "api-key" : "gateway",
          },
        };
      } catch {
        // Fall through to the Connect refusal below.
      }
    }
    return { ok: false, reason: resolved.reason };
  }
  const connectLoginMethod: ManagedLoginMethod =
    resolved.source === "local"
      ? "custom"
      : resolved.authMode === "oauth"
        ? "oauth-browser"
        : "api-key";
  return {
    ok: true,
    rebind: {
      vendor: options.vendor,
      model: resolved.model,
      providerId: resolved.provider.id,
      provider: resolved.provider,
      source: "connect",
      loginMethod: connectLoginMethod,
      ...(keyInstead !== undefined ? { keyInsteadOfSignIn: keyInstead } : {}),
    },
  };
}

export async function resolveTuiVertexProviderRebind(
  options: ResolveTuiConnectProviderRebindOptions,
): Promise<TuiProviderRebindResolution> {
  const resolveVertexBackend = options.resolveVertexBackend ?? resolveVertexChatBackend;
  const resolved = await resolveVertexBackend({
    model: options.model,
    env: options.env ?? process.env,
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
  });
  if (!resolved.ok) {
    return { ok: false, reason: resolved.reason };
  }
  return {
    ok: true,
    rebind: {
      vendor: "vertex",
      model: resolved.model,
      providerId: resolved.provider.id,
      provider: resolved.provider,
      source: "vertex",
    },
  };
}

export async function resolveTuiClaudeCodeProviderRebind(
  options: ResolveTuiConnectProviderRebindOptions,
): Promise<TuiProviderRebindResolution> {
  const resolveClaudeCodeBackend = options.resolveClaudeCodeBackend ?? resolveClaudeCodeChatBackend;
  const resolved = await resolveClaudeCodeBackend({
    model: options.model,
    env: options.env ?? process.env,
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
  });
  if (!resolved.ok) {
    return { ok: false, reason: resolved.reason };
  }
  return {
    ok: true,
    rebind: {
      vendor: CLAUDE_CODE_BACKEND,
      model: resolved.model,
      providerId: resolved.provider.id,
      provider: resolved.provider,
      source: "claude-code",
    },
  };
}

export async function resolveTuiProviderRebind(
  request: ResolveTuiConnectProviderRebindOptions,
): Promise<TuiProviderRebindResolution> {
  let options = request;
  await dropRefusedEnvKeys(options.env ?? process.env, undefined, true); // a key saved in this chat answers from here on
  if (options.vendor === "echo") {
    const provider = new EchoModelProvider();
    return { ok: true, rebind: { vendor: "echo", model: "echo", providerId: provider.id, provider, source: "builtin" } };
  }
  const rebindEnv = options.env ?? process.env;
  if (options.modelRoute !== undefined) {
    const env = options.env ?? process.env;
    const io = { env, ...(options.fetch !== undefined ? { fetch: options.fetch } : {}) };
    const again = await resolveCanonicalModelSelection(options.modelRoute.named, io, undefined, {}, options.maxRetries, options.keyHome);
    if (again?.ok === true) {
      const { provider, loginMethod } = again;
      const { vendor, model, modelRoute } = options;
      return {
        ok: true,
        rebind: { vendor, model, modelRoute, providerId: provider.id, provider, source: "builtin", ...(loginMethod !== undefined ? { loginMethod } : {}) },
      };
    }
    // Its credential is gone. Another one the person has may serve the model, asked for by its own id.
    options = { ...options, model: options.modelRoute.modelId };
  }
  // SC-004 — in-session `/model` switching on `--backend gateway` (OMEGA_MODEL_BASE_URL, stored gateway auth, or AGENTCC_API_KEY one-key gateway).
  if (options.vendor === "gateway") {
    const gatewayEnv = options.env ?? process.env;
    const rawStoredGateway = !gatewayEnv["OMEGA_MODEL_BASE_URL"]?.trim() ? loadGatewayAuth(gatewayEnv) : undefined;
    const storedGateway =
      rawStoredGateway !== undefined
        ? await (await import("../../gateway-client.js")).ensureFreshGatewayAuth(rawStoredGateway, {
            env: gatewayEnv,
            ...(options.fetch !== undefined ? { fetchImpl: options.fetch } : {})
          })
        : undefined;
    const oneKeyEnv = withOneKeyGatewayUrl(gatewayEnv);
    const oneKey =
      !gatewayEnv["OMEGA_MODEL_BASE_URL"]?.trim() && storedGateway === undefined
        ? resolveOneKeyGateway(oneKeyEnv)
        : undefined;
    const effectiveGatewayBaseUrl = gatewayEnv["OMEGA_MODEL_BASE_URL"]?.trim()
      || (storedGateway !== undefined ? gatewayCompletionsBaseUrl(storedGateway.gatewayUrl) : oneKey?.configured ? oneKey.baseUrl : undefined);
    const localOnly = localOnlyRemoteRefusal({
      env: gatewayEnv,
      provider: "gateway",
      ...(effectiveGatewayBaseUrl !== undefined ? { baseUrl: effectiveGatewayBaseUrl } : {}),
    });
    if (localOnly !== undefined) return { ok: false, reason: localOnly };
    if (!gatewayEnv["OMEGA_MODEL_BASE_URL"]?.trim() && storedGateway === undefined && !oneKey?.configured) {
      return { ok: false, reason: "The gateway backend needs OMEGA_MODEL_BASE_URL or a signed-in gateway session." };
    }
    const effectiveEnv: NodeJS.ProcessEnv = storedGateway !== undefined
      ? {
          ...gatewayEnv,
          OMEGA_MODEL_BASE_URL: gatewayCompletionsBaseUrl(storedGateway.gatewayUrl),
          OMEGA_MODEL_API_KEY: storedGateway.accessToken,
        }
      : oneKey?.configured && oneKey.baseUrl !== undefined && oneKeyEnv["AGENTCC_API_KEY"]?.trim()
        ? {
            ...gatewayEnv,
            OMEGA_MODEL_BASE_URL: oneKey.baseUrl,
            OMEGA_MODEL_API_KEY: oneKeyEnv["AGENTCC_API_KEY"]!.trim(),
          }
        : gatewayEnv;
    const resolvedModel = resolveGatewayModelId(effectiveEnv, options.model.trim().replace(/^gateway[/:]/iu, ""));
    const gatewayContextWindow =
      options.workspaceRoot !== undefined || gatewayEnv.OMEGA_HOME !== undefined || gatewayEnv.HOME !== undefined
        ? loadChatConfig(options.workspaceRoot ?? process.cwd(), gatewayEnv).gateway?.contextWindow
        : undefined;
    const provider = withProviderCredential(createGatewayChatProvider(effectiveEnv, resolvedModel, {
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      ...(gatewayContextWindow !== undefined ? { contextWindow: gatewayContextWindow } : {}),
      ...(storedGateway !== undefined ? { storedAuth: storedGateway } : {}),
    }), gatewayCredential(storedGateway, gatewayEnv));
    return { ok: true, rebind: { vendor: "gateway", model: resolvedModel, providerId: provider.id, provider, source: "builtin", loginMethod: "gateway" } };
  }
  if (isTuiConnectVendor(options.vendor)) {
    const localOnly = localOnlyRemoteRefusal({ env: rebindEnv, provider: options.vendor });
    if (localOnly !== undefined) return { ok: false, reason: localOnly };
    return await resolveTuiConnectProviderRebind(options);
  }
  if (isTuiVertexBackend(options.vendor)) {
    const localOnly = localOnlyRemoteRefusal({ env: rebindEnv, provider: "vertex" });
    if (localOnly !== undefined) return { ok: false, reason: localOnly };
    return await resolveTuiVertexProviderRebind(options);
  }
  if (isTuiClaudeCodeBackend(options.vendor)) {
    const localOnly = localOnlyRemoteRefusal({ env: rebindEnv, provider: CLAUDE_CODE_BACKEND });
    if (localOnly !== undefined) return { ok: false, reason: localOnly };
    return await resolveTuiClaudeCodeProviderRebind(options);
  }
  const customDef = loadCustomProviders(rebindEnv, options.readCustomProviders).find(
    (added) => added.id.toLowerCase() === options.vendor.toLowerCase(),
  );
  if (customDef !== undefined) {
    const localOnly = localOnlyRemoteRefusal({
      env: rebindEnv,
      provider: customDef.id,
      baseUrl: customDef.baseUrl,
    });
    if (localOnly !== undefined) return { ok: false, reason: localOnly };
  } else if (options.vendor.trim().toLowerCase() === "bedrock") {
    const localOnly = localOnlyRemoteRefusal({ env: rebindEnv, provider: "bedrock" });
    if (localOnly !== undefined) return { ok: false, reason: localOnly };
  }
  const resolveCustomBackend = options.resolveCustomBackend ?? resolveCustomProviderBackend;
  const resolved = await resolveCustomBackend({
    vendor: options.vendor,
    model: options.model,
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    ...(options.readCustomProviders !== undefined ? { read: options.readCustomProviders } : {}),
  });
  if (!resolved.ok) {
    if (options.vendor.trim().toLowerCase() !== "bedrock") return { ok: false, reason: resolved.reason };
    // No custom provider of that name answered: the built-in Bedrock, as a launch with --backend bedrock finds it.
    const env = options.env ?? process.env;
    const bedrock = await resolveBedrockModel({
      model: options.model,
      io: { env, ...(options.fetch !== undefined ? { fetch: options.fetch } : {}) },
      ...(options.workspaceRoot !== undefined ? { config: loadChatConfig(options.workspaceRoot, env) } : {}),
      ...(options.maxRetries !== undefined ? { args: ["--max-retries", String(options.maxRetries)] } : {}),
    });
    if (!bedrock.ok) return bedrock;
    const { model, provider } = bedrock;
    return { ok: true, rebind: { vendor: "bedrock", model, providerId: provider.id, provider, source: "builtin" } };
  }
  return {
    ok: true,
    rebind: {
      vendor: resolved.definition.id,
      model: resolved.model,
      providerId: resolved.provider.id,
      provider: resolved.provider,
      source: "custom",
      loginMethod: "custom",
    },
  };
}

export function applyTuiProviderRebind(
  options: ApplyTuiProviderRebindOptions,
): AppliedTuiProviderRebind {
  // Construct and register every fallible runtime object before mutating the controller's visible
  // binding. A registration failure may leave an unused provider entry, but it cannot leave the
  // session split between old route metadata and a partially applied new model/agent/tool set.
  const tools = chatToolsForProvider(
    options.rebind.provider,
    options.tools,
    options.viewImageTool,
    options.rebuildToolsForProvider,
  );
  const agent = chatAgent(
    options.rebind.providerId,
    tools,
    options.getProjectInstructionText(),
    options.getEnvironment?.(),
  );
  options.registerProvider?.(options.rebind.provider);
  options.registerAgent?.(agent);
  options.setTools?.(tools);
  options.setModel(options.rebind.model);
  options.setActiveProviderId(options.rebind.providerId);
  options.setLiveProvider(options.rebind.provider);
  options.setAgent(agent);
  return {
    agent,
    model: options.rebind.model,
    providerId: options.rebind.providerId,
    liveRebound: options.registerProvider !== undefined && options.registerAgent !== undefined,
  };
}
import { resolveCanonicalModelSelection, type ChatModelRoute } from "../backend-resolution.js";
