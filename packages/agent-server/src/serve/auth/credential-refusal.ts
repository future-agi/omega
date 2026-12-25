// The 401 for a protected request with no principal (fi-security ruling item 2 and ADDENDUM-1). A credential that is
// presented and not accepted (malformed, unknown, expired, revoked, or the token's digest sent as the bearer) is one
// answer for every kind: the response is a function of "presented", never of why the credential failed, and it echoes
// neither the value nor its digest. No credential is the `unauthorized` answer. With a project-auth hook every 401 is the
// no-identity `unauthorized` answer, presented or not. The caller runs this only after the principal is undefined.
// Carve-out: `code`, `message` and `details` reach the body only through the Studio error envelope ({error:{…}}: Studio
// routes, the A2A JSON-RPC route and the agent card). The LangGraph mount answers its fixed {"detail":"Unauthorized"} and
// the A2A HTTP+JSON binding its fixed UNAUTHENTICATED envelope (front-server.ts sendAdmissionError) for both answers, so
// there `challenge` alone carries the invalid_token / unauthorized split. A configured dispatch credential that fails its own
// check is answered before this (front-server.ts dispatchError: 401 invalid_dispatch_credential), with the presented-credential
// challenge serveRefusal401(true, hook) gives and never CORS headers (DI-4: a browser never dispatches).
import type { IncomingHttpHeaders } from "node:http";
import { STUDIO_AUTH_CHALLENGE, STUDIO_SERVE_TOKEN_FIX } from "@omega/studio-protocol";

/** The one fix both the server's invalid_token message and the SDK's local digest refusal state (no digest value in it). */
export const SERVE_TOKEN_FIX = STUDIO_SERVE_TOKEN_FIX;

/** The `WWW-Authenticate` challenge of a presented credential the server does not accept (RFC 6750 §3.1). */
export const INVALID_TOKEN_CHALLENGE = 'Bearer error="invalid_token"';

/**
 * The no-identity 401 with a project-auth hook: what to keep, what to send and what to check. It names no value and gives
 * no reason the hook found, so it says the same for every request.
 */
export const PROJECT_IDENTITY_FIX = "No valid project identity. Keep the bearer token and send a valid user credential in x-omega-project-authorization; if you sent one, check that the project's authenticate hook accepts it.";

export interface ServeRefusal401 { readonly code: "invalid_token" | "unauthorized"; readonly message: string; readonly challenge: string; /** Which credential this server takes: its own bearer token, or one that the project's own sign-in accepts. It depends on `hook` alone and never says why one failed. */ readonly details: { readonly expects: "serve_token" | "project_identity" } }

/** Whether the request carries any credential: a non-blank Authorization, or on the LangGraph mount a non-blank (or repeated) x-api-key. */
export function credentialPresented(headers: IncomingHttpHeaders, langgraph: boolean): boolean {
  const filled = (value: unknown) => typeof value === "string" && value.trim() !== "";
  if (Object.hasOwn(headers, "authorization") && filled(headers.authorization)) return true;
  if (!langgraph || !Object.hasOwn(headers, "x-api-key")) return false;
  const key: unknown = headers["x-api-key"];
  return Array.isArray(key) || filled(key);
}

/** The 401 answer: `presented` is credentialPresented, `hook` is whether the server has a project-auth hook. */
export function serveRefusal401(presented: boolean, hook: boolean): ServeRefusal401 {
  if (hook) return { code: "unauthorized", message: PROJECT_IDENTITY_FIX, challenge: STUDIO_AUTH_CHALLENGE, details: { expects: "project_identity" } };
  if (presented) return { code: "invalid_token", message: `This request's bearer token is not accepted by this agent server. ${SERVE_TOKEN_FIX}`, challenge: INVALID_TOKEN_CHALLENGE, details: { expects: "serve_token" } };
  return { code: "unauthorized", message: "This request carries no valid bearer token for this agent server.", challenge: STUDIO_AUTH_CHALLENGE, details: { expects: "serve_token" } };
}
