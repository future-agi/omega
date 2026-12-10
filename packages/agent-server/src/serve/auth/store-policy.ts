import type { ServeAction, ServePrincipal } from "./actions.js";

/** Trusted host policy; namespaces remain absolute, and the result may only narrow the user's ceiling. */
export type ServeStorePolicy = (request: {
  readonly principal: ServePrincipal;
  readonly value: Record<string, unknown>;
  readonly operation: {
    readonly operationId: string; readonly resource: "store"; readonly action: ServeAction;
    readonly method: string; readonly pathname: string;
  };
}) => { readonly namespacePrefix: readonly string[] } | Promise<{ readonly namespacePrefix: readonly string[] }>;

export const STORE_POLICY_REFUSED = Symbol("store-policy-refused");
function refused(): never { throw STORE_POLICY_REFUSED; }
function copyPrefix(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8) refused();
  const copy: unknown[] = [...value];
  if (!copy.every(part => typeof part === "string" && part.length > 0 && Buffer.byteLength(part) <= 128 && !part.includes("*"))) refused();
  return copy as string[];
}

/** Called before reading any body; neither host-hook mutation nor payload data can widen this snapshot. */
export function storePolicyCeiling(principal: ServePrincipal | undefined): { principal: ServePrincipal; prefix: string[] } {
  try {
    if (principal?.kind !== "user") refused();
    const attributes = Object.hasOwn(principal, "attributes") ? principal.attributes : undefined;
    const prefix = copyPrefix(attributes !== undefined && Object.hasOwn(attributes, "storeNamespacePrefix") ? attributes.storeNamespacePrefix : undefined);
    return { principal: structuredClone(principal), prefix };
  } catch { return refused(); }
}

/**
 * The built-in policy behind manifest `auth.storeScope: "principal"`: it grants exactly the verified user's ceiling.
 * `applyStorePolicy` still checks the result against the ceiling, so this can never widen access.
 */
export const principalStorePolicy: ServeStorePolicy = ({ principal }) => ({ namespacePrefix: storePolicyCeiling(principal).prefix });

export async function applyStorePolicy(
  policy: ServeStorePolicy, ceiling: ReturnType<typeof storePolicyCeiling>, value: Record<string, unknown>,
  operation: Parameters<ServeStorePolicy>[0]["operation"]
): Promise<string[]> {
  try {
    const result = await policy({ principal: ceiling.principal, value: structuredClone(value), operation });
    if (result === null || typeof result !== "object" || Array.isArray(result) || !Object.hasOwn(result, "namespacePrefix")) refused();
    const prefix = copyPrefix(result.namespacePrefix);
    if (prefix.length < ceiling.prefix.length || !ceiling.prefix.every((part, index) => part === prefix[index])) refused();
    return prefix;
  } catch { return refused(); }
}
