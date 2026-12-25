import {
  CONNECT_VENDORS,
  VENDOR_PROFILES,
  type VendorProfile,
} from "../connect/vendor-metadata.js";
import type { ConnectVendor } from "../connect/store.js";

const VERTEX_DEFAULT_MODEL_LITERAL = "gemini-3.5-flash";
const VERTEX_MODEL_ENV_LITERAL = "OMEGA_AGENT_LOOP_MODEL";
const VERTEX_CREDENTIALS_ENV_LITERAL = "GOOGLE_APPLICATION_CREDENTIALS";
const CLAUDE_CODE_BACKEND_LITERAL = "claude-code" as const;
const CLAUDE_CODE_DEFAULT_MODEL_LITERAL = "claude-opus-5-5";

export type ChatProviderCredentialMode =
  "none" | "gateway" | "omega-connect" | "service-account" | "local-cli";

export interface ChatProviderCatalogEntry {
  readonly backend: string;
  readonly label: string;
  readonly defaultModel: string;
  readonly kind: "echo" | "gateway" | "vertex" | "claude-code" | VendorProfile["kind"];
  readonly aliases: readonly string[];
  readonly credential: ChatProviderCredentialMode;
  readonly vendor?: ConnectVendor;
  readonly modelEnv?: string;
  readonly apiKeyEnv?: string;
  readonly keyless?: boolean;
}

const LOCAL_PROVIDER_CATALOG: readonly ChatProviderCatalogEntry[] = [
  {
    backend: "echo",
    label: "Local Echo (offline)",
    defaultModel: "echo",
    kind: "echo",
    aliases: ["local", "offline"],
    credential: "none",
  },
  {
    backend: "gateway",
    label: "Omega Gateway",
    defaultModel: "omega-default",
    kind: "gateway",
    aliases: ["omega", "futureagi"],
    credential: "gateway",
    modelEnv: "OMEGA_MODEL",
    apiKeyEnv: "OMEGA_MODEL_API_KEY",
  },
  {
    backend: "vertex",
    label: "Google Vertex AI (house model, service account)",
    defaultModel: VERTEX_DEFAULT_MODEL_LITERAL,
    kind: "vertex",
    aliases: ["vertex-ai", "gcp-vertex"],
    credential: "service-account",
    modelEnv: VERTEX_MODEL_ENV_LITERAL,
    apiKeyEnv: VERTEX_CREDENTIALS_ENV_LITERAL,
  },
  {
    // Local Claude Code CLI (`claude -p --output-format stream-json`): uses the user's own Claude
    // subscription directly through the unmodified Claude Code binary, reading or storing no token.
    backend: CLAUDE_CODE_BACKEND_LITERAL,
    label: "Claude Code (local CLI, Claude subscription)",
    defaultModel: CLAUDE_CODE_DEFAULT_MODEL_LITERAL,
    kind: "claude-code",
    aliases: ["claude-sub", "claude-subscription"],
    credential: "local-cli",
  },
];

const CONNECT_PROVIDER_CATALOG: readonly ChatProviderCatalogEntry[] = CONNECT_VENDORS.map(
  (vendor) => {
    const profile = VENDOR_PROFILES[vendor];
    return {
      backend: vendor,
      label: profile.label,
      defaultModel: profile.defaultModel,
      kind: profile.kind,
      aliases: profile.aliases ?? [],
      credential: "omega-connect",
      vendor,
      modelEnv: profile.modelEnv,
      apiKeyEnv: profile.apiKeyEnv,
      ...(profile.keyless === true ? { keyless: true } : {}),
    };
  },
);

export const CHAT_PROVIDER_CATALOG: readonly ChatProviderCatalogEntry[] = [
  ...LOCAL_PROVIDER_CATALOG,
  ...CONNECT_PROVIDER_CATALOG,
];

export function chatProviderCatalog(): readonly ChatProviderCatalogEntry[] {
  return CHAT_PROVIDER_CATALOG;
}

export function chatProviderBackendChoices(): readonly string[] {
  return CHAT_PROVIDER_CATALOG.map((entry) => entry.backend);
}

export function chatProviderCatalogEntryForBackend(
  backend: string | undefined,
): ChatProviderCatalogEntry | undefined {
  return isOwnProviderInUse(backend) ? undefined : entryNamed(backend);
}

/** The same for a rule of the managed settings, which reads a provider by all its names whatever chat is open. */
export function entryNamed(backend: string | undefined): ChatProviderCatalogEntry | undefined {
  if (backend === undefined) return undefined;
  const normalized = backend.trim().toLowerCase();
  if (normalized.length === 0) return undefined;
  return CHAT_PROVIDER_CATALOG.find(
    (entry) => entry.backend === normalized || entry.aliases.includes(normalized),
  );
}

/**
 * Omega's own backend that `id` is another name of: `echo` for `local`, `anthropic` for `claude`. `--backend` and a saved
 * backend mean that one, also when a provider the user added has this id. Undefined for a backend's main name and for
 * every other id.
 */
export function chatProviderAliasOf(id: string | undefined): string | undefined {
  const backend = entryNamed(id)?.backend;
  return backend === id?.trim().toLowerCase() ? undefined : backend;
}

/** The chat runs on `vendor` now, an option of the model picker (see {@link isAddedProviderOption}). */
export function chatProviderInUse(vendor: string): void {
  setOwnProviderInUse(chatProviderAliasOf(vendor) === undefined ? undefined : vendor);
}

/**
 * Whether `vendor`, an option of the model picker, is a provider the person added: Omega's own options have their main
 * names there, so any other name, also another name of one of them, is the person's.
 */
export function isAddedProviderOption(vendor: string): boolean {
  return chatProviderCatalogEntryForBackend(vendor)?.backend !== vendor.trim().toLowerCase();
}

export function chatProviderBackendId(backend: string | undefined, fallback = "echo"): string {
  const entry = chatProviderCatalogEntryForBackend(backend);
  if (entry !== undefined) return entry.backend;
  const trimmed = backend?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed.toLowerCase() : fallback;
}

/** Printed where a command needs a model id only the operator can name. Not a model id: setup never saves it. */
export const CHAT_MODEL_PLACEHOLDER = "<id>";

/** The model a backend runs without `--model`: {@link CHAT_MODEL_PLACEHOLDER} for one the catalog has no default for. */
export function chatProviderDefaultModel(backend: string | undefined): string {
  const entry = chatProviderCatalogEntryForBackend(backend);
  if (entry !== undefined) return entry.defaultModel;
  return backend?.trim() ? CHAT_MODEL_PLACEHOLDER : "echo";
}
import { isOwnProviderInUse, setOwnProviderInUse } from "../connect/own-provider-in-use.js"; // last, so no line above moves
