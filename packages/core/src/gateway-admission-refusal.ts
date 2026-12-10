/** Value-free policy identity attached to a typed gateway admission refusal. */
export interface GatewayAdmissionRefusal {
  readonly httpStatus: number;
  readonly type: "rate_limit_error" | "invalid_request_error" | "server_error" | "payment_required" | "overloaded_error" | "api_error";
  readonly code: "org_budget_exceeded" | "budget_state_unavailable" | "call_cap_unenforceable" | "agent_budget_exhausted";
  readonly capScope: "agent" | "key";
  readonly capRef: string;
  readonly capKind: "daily" | "run";
  readonly policyRevision: number;
}

/** Read only own data fields; malformed, inherited and accessor-backed identities are not evidence. */
function field(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
}

/** Validate and copy only the seven value-free fields, never the message or arbitrary error metadata. */
export function readGatewayAdmissionRefusal(value: unknown): GatewayAdmissionRefusal | undefined {
  try {
    const httpStatus = field(value, "httpStatus");
    const type = field(value, "type");
    const code = field(value, "code");
    const capScope = field(value, "capScope");
    const capRef = field(value, "capRef");
    const capKind = field(value, "capKind");
    const policyRevision = field(value, "policyRevision");
    const known =
      (httpStatus === 429 && type === "rate_limit_error" && code === "org_budget_exceeded") ||
      (httpStatus === 503 && (type === "invalid_request_error" || type === "server_error" || type === "overloaded_error") && code === "budget_state_unavailable") ||
      (httpStatus === 402 && (type === "invalid_request_error" || type === "payment_required" || type === "api_error") && code === "call_cap_unenforceable") ||
      (httpStatus === 402 && (type === "payment_required" || type === "api_error") && code === "agent_budget_exhausted");
    if (!known || (capScope !== "agent" && capScope !== "key") ||
        typeof capRef !== "string" || capRef.length === 0 || [...capRef].length > 128 ||
        (capKind !== "daily" && capKind !== "run") ||
        typeof policyRevision !== "number" || !Number.isSafeInteger(policyRevision) || policyRevision < 0) return undefined;
    return {
      httpStatus, type, code, capScope, capRef, capKind, policyRevision
    } as GatewayAdmissionRefusal;
  } catch {
    return undefined;
  }
}

/** Decode the HTTP error envelope, not an Error.message. Missing identity stays on the legacy path. */
export function parseGatewayAdmissionRefusal(httpStatus: number, body: string): GatewayAdmissionRefusal | undefined {
  try {
    const error = field(JSON.parse(body), "error");
    const metadata = field(error, "metadata");
    return readGatewayAdmissionRefusal({
      httpStatus,
      type: field(error, "type"),
      code: field(error, "code"),
      capScope: field(metadata, "cap_scope"),
      capRef: field(metadata, "cap_ref"),
      capKind: field(metadata, "cap_kind"),
      policyRevision: field(metadata, "policy_revision")
    });
  } catch {
    return undefined;
  }
}
