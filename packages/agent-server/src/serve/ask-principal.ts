import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { ServePrincipal } from "./auth/actions.js";

export const ASK_PRINCIPAL_HEADER = "x-omega-ask-principal";
export const serveAskPrincipals = new WeakMap<IncomingMessage, string>();

export function serveAskPrincipal(principal: ServePrincipal, dispatchScope?: string | null): string {
  return createHash("sha256").update(JSON.stringify([principal.kind, "id" in principal ? principal.id : null,
    principal.kind === "dispatch" ? dispatchScope ?? null : null])).digest("hex");
}
