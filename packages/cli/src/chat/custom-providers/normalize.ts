import type {
  CustomProviderDef,
  CustomProviderKind,
} from "./types.js";

const VALID_KINDS: ReadonlySet<string> = new Set<CustomProviderKind>(["anthropic", "openai-compatible"]);

function nonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

export function normalizeCustomProvider(raw: unknown, reservedIds: ReadonlySet<string>): CustomProviderDef | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const r = raw as Record<string, unknown>;
  const id = nonEmptyString(r.id) ? r.id.trim() : "";
  if (id === "" || reservedIds.has(id.toLowerCase())) {
    return null;
  }
  const kind = nonEmptyString(r.kind) ? r.kind.trim() : "";
  if (!VALID_KINDS.has(kind)) {
    return null;
  }
  if (!nonEmptyString(r.apiKeyEnv) || !nonEmptyString(r.defaultModel)) {
    return null;
  }
  const baseUrl = nonEmptyString(r.baseUrl) ? r.baseUrl.trim() : undefined;
  if (kind === "openai-compatible" && baseUrl === undefined) {
    return null;
  }
  const models = Array.isArray(r.models) ? r.models.filter(nonEmptyString).map((m) => m.trim()) : [];
  return {
    id,
    label: nonEmptyString(r.label) ? r.label.trim() : id,
    kind: kind as CustomProviderKind,
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    apiKeyEnv: r.apiKeyEnv.trim(),
    defaultModel: r.defaultModel.trim(),
    models: models.length > 0 ? models : [r.defaultModel.trim()],
  };
}
