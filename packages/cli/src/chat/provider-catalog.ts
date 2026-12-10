import { resolveOneKeyGateway, resolveVertexCredentialsPath, VERTEX_CREDENTIAL_ENV_KEYS } from "@omega/core";
import { gatewayCompletionsBaseUrl } from "../gateway-auth-store.js";
import {
  CONNECT_VENDORS,
  VENDOR_PROFILES
} from "../connect/backend.js";
import type { VendorProfile } from "../connect/backend.js";
import type { ConnectVendor } from "../connect/store.js";
import {
  VERTEX_CREDENTIALS_ENV,
  VERTEX_DEFAULT_MODEL,
  VERTEX_MODEL_ENV
} from "./vertex-backend.js";

export type ChatProviderCredentialMode = "none" | "gateway" | "omega-connect" | "service-account";

export interface ChatProviderCatalogEntry {
  readonly backend: string;
  readonly label: string;
  readonly defaultModel: string;
  readonly kind: "echo" | "gateway" | "vertex" | VendorProfile["kind"];
  readonly aliases: readonly string[];
  readonly credential: ChatProviderCredentialMode;
  readonly vendor?: ConnectVendor;
  readonly modelEnv?: string;
  readonly apiKeyEnv?: string;
  /** A local server (Ollama, LM Studio) that answers with no key; `apiKeyEnv` is then optional, sent when set. */
  readonly keyless?: boolean;
}

const LOCAL_PROVIDER_CATALOG: readonly ChatProviderCatalogEntry[] = [
  {
    backend: "echo",
    label: "Local Echo (offline)",
    defaultModel: "echo",
    kind: "echo",
    aliases: ["local", "offline"],
    credential: "none"
  },
  {
    backend: "gateway",
    label: "Omega Gateway",
    defaultModel: "omega-default",
    kind: "gateway",
    aliases: ["omega", "futureagi"],
    credential: "gateway",
    modelEnv: "OMEGA_MODEL",
    apiKeyEnv: "OMEGA_MODEL_API_KEY"
  },
  {
    // The house model: gemini-3.5-flash on Google Vertex AI, service-account auth. Not a Connect
    // vendor (see `chat/vertex-backend.ts`'s docstring) — a local built-in like echo/gateway, backed
    // by the SAME provider construction the harness and the registry already use for Vertex.
    backend: "vertex",
    label: "Google Vertex AI (house model, service account)",
    defaultModel: VERTEX_DEFAULT_MODEL,
    kind: "vertex",
    aliases: ["vertex-ai", "gcp-vertex"],
    credential: "service-account",
    modelEnv: VERTEX_MODEL_ENV,
    apiKeyEnv: VERTEX_CREDENTIALS_ENV
  }
];

const CONNECT_PROVIDER_CATALOG: readonly ChatProviderCatalogEntry[] = CONNECT_VENDORS.map((vendor) => {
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
    ...(profile.keyless === true ? { keyless: true } : {})
  };
});

const CHAT_PROVIDER_CATALOG: readonly ChatProviderCatalogEntry[] = [
  ...LOCAL_PROVIDER_CATALOG,
  ...CONNECT_PROVIDER_CATALOG
];

export function chatProviderCatalog(): readonly ChatProviderCatalogEntry[] {
  return CHAT_PROVIDER_CATALOG;
}

export function chatProviderBackendChoices(): readonly string[] {
  return CHAT_PROVIDER_CATALOG.map((entry) => entry.backend);
}

export function chatProviderCatalogEntryForBackend(
  backend: string | undefined
): ChatProviderCatalogEntry | undefined {
  if (backend === undefined) {
    return undefined;
  }
  const normalized = backend.trim().toLowerCase();
  if (normalized.length === 0) {
    return undefined;
  }
  return CHAT_PROVIDER_CATALOG.find(
    (entry) => entry.backend === normalized || entry.aliases.includes(normalized)
  );
}

export function chatProviderBackendId(backend: string | undefined, fallback = "echo"): string {
  const entry = chatProviderCatalogEntryForBackend(backend);
  if (entry !== undefined) {
    return entry.backend;
  }
  const trimmed = backend?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed.toLowerCase() : fallback;
}

export function chatProviderDefaultModel(backend: string | undefined): string {
  const entry = chatProviderCatalogEntryForBackend(backend);
  if (entry !== undefined) {
    return entry.defaultModel;
  }
  const trimmed = backend?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed.toLowerCase() : "echo";
}

export function chatProviderCredentialEnv(backend: string | undefined): string | undefined {
  return chatProviderCatalogEntryForBackend(backend)?.apiKeyEnv;
}

/** False for a keyless local server: `omega chat --backend ollama` resolves and answers with no key (connect/backend.ts). */
export function chatProviderCredentialRequired(backend: string | undefined): boolean {
  const entry = chatProviderCatalogEntryForBackend(backend);
  return entry?.keyless !== true && (entry?.credential === "omega-connect" || entry?.credential === "service-account");
}

export function chatProviderVendor(backend: string | undefined): ConnectVendor | undefined {
  return chatProviderCatalogEntryForBackend(backend)?.vendor;
}

export function parseChatProviderBackendAnswer(value: string, fallback: string): string {
  const entry = chatProviderCatalogEntryForBackend(value);
  return entry !== undefined ? entry.backend : fallback;
}

export function chatProviderSetupDetail(backend: string, model: string): string {
  const entry = chatProviderCatalogEntryForBackend(backend);
  if (entry?.credential === "none") {
    return `${entry.backend} / ${model}; local no-secret provider ready`;
  }
  if (entry?.credential === "gateway") {
    return `${entry.backend} / ${model}; gateway runtime provider`;
  }
  if (entry?.credential === "omega-connect") {
    return `${entry.backend} / ${model}; ${entry.label} via Omega Connect${entry.apiKeyEnv !== undefined ? ` or ${entry.apiKeyEnv}` : ""}`;
  }
  if (entry?.credential === "service-account") {
    return `${entry.backend} / ${model}; ${entry.label}${entry.apiKeyEnv !== undefined ? ` via ${entry.apiKeyEnv}` : ""}`;
  }
  return `${backend} / ${model}`;
}

function credentialEnvironmentStatus(
  entry: ChatProviderCatalogEntry & { readonly apiKeyEnv: string },
  env: NodeJS.ProcessEnv | undefined
): { readonly name: string; readonly present: boolean } {
  if (entry.credential === "service-account") {
    return {
      name: VERTEX_CREDENTIAL_ENV_KEYS.find((name) => env?.[name]?.trim()) ?? VERTEX_CREDENTIAL_ENV_KEYS.join(", "),
      present: resolveVertexCredentialsPath(env ?? {}) !== undefined
    };
  }
  return { name: entry.apiKeyEnv, present: typeof env?.[entry.apiKeyEnv] === "string" && env[entry.apiKeyEnv]!.length > 0 };
}

/** Ollama or LM Studio on this machine: it answers with no key, so its check passes without one. */
function keylessLocalServerCheck(entry: ChatProviderCatalogEntry): { readonly level: "recommended"; readonly ok: true; readonly detail: string } {
  const optional = entry.apiKeyEnv !== undefined ? ` (${entry.apiKeyEnv} is optional, sent when set)` : "";
  return { level: "recommended", ok: true, detail: `${entry.backend} is a local server; no key needed${optional}` };
}

function oneKeyGatewayConfiguredForVendor(
  vendor: string,
  env: NodeJS.ProcessEnv | undefined
): boolean {
  if (!env) return false;
  if (vendor === "azure" || vendor === "bedrock") return false;
  const effectiveEnv =
    !env["AGENTCC_BASE_URL"]?.trim() && env["OMEGA_GATEWAY_URL"]?.trim()
      ? { ...env, AGENTCC_BASE_URL: gatewayCompletionsBaseUrl(env["OMEGA_GATEWAY_URL"]) }
      : env;
  return resolveOneKeyGateway(effectiveEnv).configured;
}

export function chatProviderCredentialCheck(
  backend: string,
  env: NodeJS.ProcessEnv | undefined,
  storedCredentialBackends?: readonly string[]
): { readonly level: "recommended"; readonly ok: boolean; readonly detail: string; readonly next?: string } {
  const entry = chatProviderCatalogEntryForBackend(backend);
  if (entry?.credential === "none") {
    return {
      level: "recommended",
      ok: true,
      detail: "offline echo backend; no credential required"
    };
  }
  if (entry?.keyless === true) {
    return keylessLocalServerCheck(entry);
  }
  if (entry?.credential === "gateway") {
    return {
      level: "recommended",
      ok: true,
      detail: entry.apiKeyEnv !== undefined
        ? `${entry.backend} credentials are managed by gateway runtime env (${entry.apiKeyEnv} optional)`
        : `${entry.backend} credentials are managed by gateway runtime env`
    };
  }
  if (
    (entry?.credential === "omega-connect" || entry?.credential === "service-account") &&
    entry.apiKeyEnv !== undefined
  ) {
    const { name, present } = credentialEnvironmentStatus({ ...entry, apiKeyEnv: entry.apiKeyEnv }, env);
    // "service-account" vendors (vertex) have no Connect store entry, so this is always false for
    // them — harmless, `present` alone carries the check.
    const storedPresent = storedCredentialBackends?.some((storedBackend) => chatProviderBackendId(storedBackend) === entry.backend) === true;
    const oneKeyPresent = !present && !storedPresent && entry.credential === "omega-connect" && oneKeyGatewayConfiguredForVendor(entry.backend, env);
    return {
      level: "recommended",
      ok: present || storedPresent || oneKeyPresent,
      detail: present
        ? `${name} present (value redacted)`
        : storedPresent
          ? `${entry.backend} stored credential present (value redacted)`
          : oneKeyPresent
            ? "AGENTCC_API_KEY present (via Future AGI gateway, value redacted)"
            : `${name} not present in this chat environment and no stored ${entry.backend} credential found`,
      ...(!present && !storedPresent && !oneKeyPresent ? { next: "omega setup" } : {})
    };
  }
  return {
    level: "recommended",
    ok: true,
    detail: `${backend} credentials are managed outside chat verify`
  };
}

export function chatProviderSmokeCredentialCheck(
  backend: string,
  env: NodeJS.ProcessEnv | undefined,
  storedCredentialBackends: readonly string[] | undefined
): { readonly level: "required" | "recommended"; readonly ok: boolean; readonly detail: string; readonly next?: string } {
  const entry = chatProviderCatalogEntryForBackend(backend);
  if (entry?.credential === "none") {
    return {
      level: "required",
      ok: true,
      detail: "offline echo backend; no credential required"
    };
  }
  if (entry?.keyless === true) {
    return keylessLocalServerCheck(entry);
  }
  if (entry?.credential === "gateway") {
    return {
      level: "recommended",
      ok: true,
      detail: entry.apiKeyEnv !== undefined
        ? `${entry.backend} credentials are managed by gateway runtime env (${entry.apiKeyEnv} optional)`
        : `${entry.backend} credentials are managed by gateway runtime env`
    };
  }
  if (
    (entry?.credential === "omega-connect" || entry?.credential === "service-account") &&
    entry.apiKeyEnv !== undefined
  ) {
    const { name, present: envPresent } = credentialEnvironmentStatus({ ...entry, apiKeyEnv: entry.apiKeyEnv }, env);
    const storedPresent = storedCredentialBackends?.some((storedBackend) => chatProviderBackendId(storedBackend) === entry.backend) === true;
    const oneKeyPresent = !envPresent && !storedPresent && entry.credential === "omega-connect" && oneKeyGatewayConfiguredForVendor(entry.backend, env);
    return {
      level: "required",
      ok: envPresent || storedPresent || oneKeyPresent,
      detail: envPresent
        ? `${name} present (value redacted)`
        : storedPresent
          ? `${entry.backend} stored credential present (value redacted)`
          : oneKeyPresent
            ? "AGENTCC_API_KEY present (via Future AGI gateway, value redacted)"
            : `${name} not present and no stored ${entry.backend} credential found`,
      ...(!envPresent && !storedPresent && !oneKeyPresent ? { next: "omega setup or set credential env var" } : {})
    };
  }
  return {
    level: "recommended",
    ok: true,
    detail: `${backend} credentials are managed outside setup smoke`
  };
}
