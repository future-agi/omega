import { withBuiltInToolIdentity, type ToolApprovalRequest } from "@omega/core";

/**
 * A gate test's request as a call of Omega's own tool of that name carries it: its annotations
 * carry the built-in identity only Omega's tool constructors set, which the gates key on. A request whose
 * annotations say the tool came from elsewhere (a provenance other than "local") is returned unchanged, so the gate
 * treats it as a tool that is not Omega's own, whatever its name.
 */
export function asBuiltInCall<T extends ToolApprovalRequest>(request: T): T {
  const annotations = request.annotations;
  if (annotations?.provenance !== undefined && annotations.provenance.kind !== "local") return request;
  return { ...request, annotations: withBuiltInToolIdentity(String(request.toolName), annotations ?? {}) };
}
