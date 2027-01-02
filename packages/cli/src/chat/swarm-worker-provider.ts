/**
 * Lazy-loaded per-worker model provider resolver for Swarm `/swarm model` overrides.
 * Loaded via dynamic `import()` only when a delegated worker requests a model outside
 * the session's active provider so chat startup carries zero extra bundle bytes.
 */
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "@omega/core";
import { ownField } from "../own-fields.js";

const SWARM_KNOWN_VENDOR_PREFIXES: ReadonlySet<string> = new Set([
  "openrouter",
  "openai",
  "openai-chatgpt",
  "anthropic",
  "google",
  "vertex",
  "bedrock",
  "gateway",
  "groq",
  "xai",
  "deepseek",
  "mistral",
  "ollama",
  "lmstudio",
  "together",
  "fireworks",
  "cerebras",
  "perplexity",
  "huggingface",
  "qwen",
  "moonshot",
  "zai",
  "nvidia",
  "poe",
  "cohere",
  "azure",
  "github-copilot",
  "claude-code",
  "baseten",
  "nebius",
  "upstage",
  "ai21",
  "siliconflow",
  "sarvam",
  "deepinfra",
  "sambanova",
  "aimlapi",
  "clova",
  "featherless",
  "telnyx",
  "apertis",
  "doubleword",
  "snowflake-cortex",
  "opencode",
  "gitlab",
  "digitalocean",
]);
const SWARM_SYNTHETIC_MODEL_RE = /^(?:echo|mock|stub|fake|fixture)(?:[:/_-]|$)/iu;

export function splitSwarmModelSpec(
  raw: string,
  fallbackVendor: string | undefined,
): { readonly vendor?: string; readonly model: string; readonly isSynthetic: boolean } {
  const trimmed = raw.trim();
  if (SWARM_SYNTHETIC_MODEL_RE.test(trimmed)) {
    return { model: trimmed, isSynthetic: true };
  }
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    const prefix = trimmed.slice(0, colonIdx).trim().toLowerCase();
    const rest = trimmed.slice(colonIdx + 1).trim();
    if (SWARM_KNOWN_VENDOR_PREFIXES.has(prefix) && rest.length > 0) {
      return { vendor: prefix, model: rest, isSynthetic: SWARM_SYNTHETIC_MODEL_RE.test(rest) };
    }
  }
  const vendor =
    fallbackVendor !== undefined && fallbackVendor.trim().length > 0
      ? fallbackVendor.trim().toLowerCase()
      : undefined;
  return { ...(vendor !== undefined ? { vendor } : {}), model: trimmed, isSynthetic: false };
}

export function aliasSwarmWorkerProvider(
  inner: ModelProvider,
  id: string,
  wireModel?: string,
): ModelProvider {
  if (inner.id === id && wireModel === undefined) return inner;
  const rewrite = (request: ModelRequest): ModelRequest =>
    wireModel !== undefined
      ? { ...request, agent: { ...request.agent, model: wireModel } }
      : request;
  return {
    ...inner,
    id,
    get supports() {
      return inner.supports;
    },
    get toolResultMedia() {
      return inner.toolResultMedia;
    },
    generate: (request) => inner.generate(rewrite(request)),
    ...(inner.stream !== undefined
      ? {
          stream: async function* (request: ModelRequest): AsyncIterable<ModelStreamEvent> {
            yield* inner.stream!(rewrite(request));
          },
        }
      : {}),
  };
}

export async function ensureRegisteredSwarmWorkerProvider(params: {
  readonly desiredModel: string;
  readonly hasProvider: (id: string) => boolean;
  readonly registerProvider: (provider: ModelProvider) => void;
  readonly fallbackVendor: string | undefined;
  readonly injectedProvider: ModelProvider | undefined;
  readonly overrides: Readonly<Record<string, unknown>>;
  readonly resolveRealProvider: (spec: {
    readonly vendor: string;
    readonly model: string;
  }) => Promise<{ readonly provider: ModelProvider; readonly model: string } | undefined>;
}): Promise<boolean> {
  const trimmed = params.desiredModel.trim();
  if (trimmed.length === 0) return false;
  if (params.hasProvider(trimmed)) return true;
  const parsed = splitSwarmModelSpec(trimmed, params.fallbackVendor);
  if (params.injectedProvider !== undefined) {
    const isExplicitOverride = Object.keys(params.overrides).some((k) => {
      const entry = ownField(params.overrides, k);
      return (
        entry !== undefined &&
        entry !== null &&
        typeof entry === "object" &&
        ownField(entry as Record<string, unknown>, "model") === trimmed
      );
    });
    if (!isExplicitOverride) return false;
    params.registerProvider(
      aliasSwarmWorkerProvider(params.injectedProvider, trimmed, parsed.model),
    );
    return true;
  }
  if (parsed.isSynthetic || parsed.vendor === undefined) return false;
  const resolved = await params
    .resolveRealProvider({ vendor: parsed.vendor, model: parsed.model })
    .catch(() => undefined);
  if (resolved === undefined) return false;
  params.registerProvider(aliasSwarmWorkerProvider(resolved.provider, trimmed, resolved.model));
  return true;
}

import { checkSwarmModelCredentialWarning } from "./swarm-controls.js";
import { newSwarmRequest, parseSwarmCommand, SWARM_HELP } from "./swarm-live-controls.js";
import type { SwarmOfChat } from "./swarm-of-chat.js";
import type { ChatToolSurface } from "./tool-surface.js";
import { createChatReasoningEffortProvider } from "./reasoning-effort-provider.js";

export function handleLineSwarmSlashCommandImpl(params: {
  readonly line: string;
  readonly swarm: SwarmOfChat;
  readonly controls: {
    applySwarmRouteCommand: (
      raw: string,
      options?: { readonly checkModelCredential?: (model: string) => string | undefined },
    ) => {
      readonly handled: boolean;
      readonly message: string;
    };
  };
  readonly env?: NodeJS.ProcessEnv;
  readonly activeVendor?: string;
  readonly setCoordinatorPolicy?: (policy: SwarmOfChat["coordinatorPolicy"]) => void;
  readonly toolSurface: ChatToolSurface;
  readonly write: (text: string) => void;
  readonly setPendingTurn: (text: string) => void;
  readonly setPendingCoordinator: () => void;
}): boolean {
  const cmd = parseSwarmCommand(params.line);
  if (
    cmd === undefined ||
    (cmd.kind !== "route" && cmd.kind !== "mode" && cmd.kind !== "new" && cmd.kind !== "help")
  ) {
    return false;
  }
  if (cmd.kind === "route") {
    const outcome = params.controls.applySwarmRouteCommand(cmd.raw, {
      checkModelCredential: (model) =>
        checkSwarmModelCredentialWarning({
          model,
          env: params.env ?? process.env,
          ...(params.activeVendor !== undefined ? { activeVendor: params.activeVendor } : {}),
        }),
    });
    params.write(`${outcome.handled ? outcome.message : SWARM_HELP}\n`);
    return true;
  }
  if (cmd.kind === "mode") {
    const policy = params.swarm.setExecutionMode(cmd.mode);
    params.setCoordinatorPolicy?.(policy);
    if (policy.enabled) (params.toolSurface.deferred as Set<string>).delete("delegate_to_society");
    const msg =
      cmd.mode === "on"
        ? "Swarm Coordinator Mode: ON — main thread strips heavy execution tools and delegates parallel work to workers."
        : cmd.mode === "off"
          ? "Swarm Coordinator Mode: OFF — inline main-thread execution tools restored."
          : "Swarm Coordinator Mode: AUTO — inline by default, coordinator-first when /swarm new runs.";
    params.write(`${msg}\n`);
    return true;
  }
  if (cmd.kind === "new") {
    params.setPendingCoordinator();
    (params.toolSurface.deferred as Set<string>).delete("delegate_to_society");
    params.setPendingTurn(newSwarmRequest(cmd.task, false));
    return true;
  }
  params.write(`${SWARM_HELP}\n`);
  return true;
}

export async function ensureSwarmWorkerWithRebind(params: {
  readonly desiredModel: string;
  readonly hasProvider: (id: string) => boolean;
  readonly registerProvider: (provider: ModelProvider) => void;
  readonly fallbackVendor: string | undefined;
  readonly injectedProvider: ModelProvider | undefined;
  readonly overrides: Readonly<Record<string, unknown>>;
  readonly forwardLimits: boolean;
  readonly rebind: (spec: {
    readonly vendor: string;
    readonly model: string;
  }) => Promise<{ readonly provider: ModelProvider; readonly model: string } | undefined>;
  readonly wrapResolved?: (
    raw: ModelProvider,
    decorated: ModelProvider,
    trimmed: string,
    model: string,
  ) => ModelProvider;
}): Promise<boolean> {
  return ensureRegisteredSwarmWorkerProvider({
    desiredModel: params.desiredModel,
    hasProvider: params.hasProvider,
    registerProvider: params.registerProvider,
    fallbackVendor: params.fallbackVendor,
    injectedProvider: params.injectedProvider,
    overrides: params.overrides,
    resolveRealProvider: async ({ vendor, model }) => {
      const resolved = await params.rebind({ vendor, model });
      if (resolved === undefined) return undefined;
      const trimmed = params.desiredModel.trim();
      const decorated = createChatReasoningEffortProvider(resolved.provider, {
        getEffort: () => "",
        getModel: () => resolved.model,
        getProviderId: () => trimmed,
        forwardLimits: params.forwardLimits,
      });
      return {
        provider:
          params.wrapResolved !== undefined
            ? params.wrapResolved(resolved.provider, decorated, trimmed, resolved.model)
            : decorated,
        model: resolved.model,
      };
    },
  });
}
