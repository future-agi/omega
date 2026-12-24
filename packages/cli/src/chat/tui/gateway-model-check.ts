import { gatewayCompletionsBaseUrl, loadGatewayAuth } from "../../gateway-auth-store.js";
import type { TypedModelTarget } from "./model-query.js";

/** How long `/model <id>` waits for the gateway's model list before switching unchecked. */
export const GATEWAY_MODEL_LIST_TIMEOUT_MS = 4_000;

/**
 * The id of a bare `/model <id>` that resolved to the active gateway (model-query.ts, SC-004): one token with no
 * `gateway` prefix. Only this form is checked against the gateway's list; `/model gateway <id>` passes any id through.
 */
export function bareGatewayModelId(
  query: string | undefined,
  target: TypedModelTarget,
): string | undefined {
  if (
    target.kind !== "switch" ||
    target.vendor.toLowerCase() !== "gateway" ||
    target.modelId === undefined
  ) {
    return undefined;
  }
  const tokens = (query ?? "")
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  if (tokens.length !== 1 || /^gateway[/:]/iu.test(tokens[0]!)) {
    return undefined;
  }
  return target.modelId;
}

export type GatewayModelPick =
  { readonly ok: true; readonly modelId: string } | { readonly ok: false; readonly note: string };

/** `listed` undefined means the list could not be read: the id is used as typed. */
export function checkGatewayModelPick(
  modelId: string,
  listed: readonly string[] | undefined,
): GatewayModelPick {
  if (listed === undefined || listed.includes(modelId)) {
    return { ok: true, modelId };
  }
  const caseMatch = listed.find((id) => id.toLowerCase() === modelId.toLowerCase());
  if (caseMatch !== undefined) {
    return { ok: true, modelId: caseMatch };
  }
  return {
    ok: false,
    note: `"${modelId}" isn't in the gateway's model list, so the model was not changed. To use it anyway: /model gateway ${modelId}`,
  };
}

export interface ListGatewayModelIdsOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

/**
 * The model ids the active gateway lists (`GET <base>/models`), reached the way a gateway switch is
 * (provider-rebind.ts): OMEGA_MODEL_BASE_URL with OMEGA_MODEL_API_KEY, else the signed-in gateway session.
 * `undefined` when there is no gateway, or the list cannot be read (error, timeout, unexpected body).
 */
export async function listGatewayModelIds(
  options: ListGatewayModelIdsOptions,
): Promise<readonly string[] | undefined> {
  const envBase = options.env["OMEGA_MODEL_BASE_URL"]?.trim();
  const stored = envBase ? undefined : loadGatewayAuth(options.env);
  const base =
    envBase || (stored !== undefined ? gatewayCompletionsBaseUrl(stored.gatewayUrl) : undefined);
  if (base === undefined) {
    return undefined;
  }
  const key =
    stored !== undefined ? stored.accessToken : options.env["OMEGA_MODEL_API_KEY"]?.trim();
  const fetchFn = options.fetch ?? fetch;
  try {
    const res = await fetchFn(`${base.replace(/\/+$/u, "")}/models`, {
      method: "GET",
      headers: key ? { authorization: `Bearer ${key}` } : {},
      signal: AbortSignal.timeout(options.timeoutMs ?? GATEWAY_MODEL_LIST_TIMEOUT_MS),
    });
    if (!res.ok) {
      return undefined;
    }
    const body = (await res.json()) as { readonly data?: unknown };
    if (!Array.isArray(body.data)) {
      return undefined;
    }
    const ids = body.data
      .map((entry: unknown) =>
        typeof entry === "object" && entry !== null
          ? (entry as { readonly id?: unknown }).id
          : undefined,
      )
      .filter((id): id is string => typeof id === "string" && id.length > 0);
    return ids.length > 0 ? ids : undefined;
  } catch {
    return undefined;
  }
}
