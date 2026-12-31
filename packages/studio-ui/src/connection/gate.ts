// The connection gate: one concern, pure. The page shows a gate (no key, key not accepted, server not
// reachable, browser offline, protocol mismatch) only from the answer to a real request: a 401, a fetch that did not
// reach the server, or an info document that names no protocol version this page speaks.

import { StudioClientError, StudioStreamRefused, type StudioInfo } from "@omega/studio-protocol/client";

/** The protocol version this page speaks. */
export const UI_PROTOCOL_VERSION = "1.0";

export type GateState =
  | { readonly kind: "checking" }
  | { readonly kind: "ready"; readonly info: StudioInfo }
  | { readonly kind: "no-token"; readonly shared?: boolean; readonly served?: boolean; readonly via?: ServerKind; readonly server?: StudioServerKind }
  | { readonly kind: "rejected"; readonly shared?: boolean; readonly served?: boolean; readonly via?: ServerKind; readonly server?: StudioServerKind }
  | { readonly kind: "forbidden" }
  | { readonly kind: "unreachable" }
  | { readonly kind: "offline" }
  | { readonly kind: "skew"; readonly serverVersions: readonly string[] };

export type GateKind = GateState["kind"];

/**
 * Which server a refusal came from, when its own words say so: omega dev, or omega serve with its bearer token. A key card
 * is for that server (omega dev's Studio key or omega serve's token); one whose refusal names none may still be read as
 * omega serve from its public health answer (server-kind.ts).
 */
export type ServerKind = "dev" | "serve";

/**
 * The server a key card is for, read from its public health answer when the refusal names none (server-kind.ts): omega dev
 * (the project's Studio key) or omega serve (its access token). Such a card keeps the key card's own words
 * (reconnect-key-refusal.test.tsx, reconnect-serve.test.tsx); a refusal that names its server (`via`) has that server's words.
 */
export type StudioServerKind = ServerKind;

/** What a server says a refused request is without (`error.details.expects`): its own token, the project's sign-in, or omega dev's key. */
const EXPECTS = ["serve_token", "project_identity", "studio_key"] as const;
type Expects = (typeof EXPECTS)[number];
/** The server's words, and what it expects when it says so. */
export interface Refusal { readonly message: string; readonly expects: Expects | undefined }

const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null && Object.hasOwn(value, name) ? (value as Record<string, unknown>)[name] : undefined;
const expected = (details: unknown): Expects | undefined => EXPECTS.find((item) => item === field(details, "expects"));

/** The refusal of a failed request. A refused stream carries the whole answer as text. */
function refusalOf(error: Error): Refusal {
  const plain: Refusal = { message: error.message, expects: error instanceof StudioClientError ? expected(error.details) : undefined };
  if (!(error instanceof StudioStreamRefused)) return plain;
  try { return refusalIn(JSON.parse(error.body)) ?? plain; }
  catch { return plain; }
}

/** The refusal in an answer's body, when it holds one. */
export function refusalIn(body: unknown): Refusal | undefined {
  const error = field(body, "error"), message = field(error, "message");
  return typeof message === "string" ? { message, expects: expected(field(error, "details")) } : undefined;
}

/**
 * The server a 401 names, by what it says it expects. One that does not say so (up to 1.12.2) is known by its words: omega
 * dev's names the "Studio key" the request is without (studio request-gate.ts; an older one asks to open "the link omega dev
 * printed"), omega serve's names "this agent server" and its bearer token (agent-server front-server.ts). A refusal in any
 * other words (or a server with a project sign-in, which `served` covers) names no server.
 */
export function serverOfRefusal(message: string, expects?: Expects): ServerKind | undefined {
  if (expects === "studio_key") return "dev";
  if (expects === "serve_token") return "serve";
  if (expects === "project_identity") return undefined;
  if (/carries no valid Studio key|link omega dev printed/i.test(message)) return "dev";
  // No token ("no valid bearer token for this agent server") or one it does not take ("bearer token is not accepted by this agent server").
  if (/bearer token (?:for|is not accepted by) this agent server/i.test(message)) return "serve";
  return undefined;
}

/**
 * Whether a refusal says that the page was reached by a shared link (studio auth/visitors.ts): with a key that is not the server's
 * (any more), or on a path a visitor may not ask. Its card is for who was sent the link, not for who runs omega dev.
 */
export function refusedOnSharedLink(message: string): boolean {
  return /^This (?:link does not open Studio|is a shared link)\./.test(message);
}

/** What an info answer means: ready, or a protocol this page does not speak. */
export function gateForInfo(info: StudioInfo): GateState {
  const versions = Array.isArray(info.supported) ? info.supported : [];
  return versions.includes(UI_PROTOCOL_VERSION) ? { kind: "ready", info } : { kind: "skew", serverVersions: versions };
}

/** The gate a failed request calls for, or undefined when the failure is about that request alone. */
export function gateForFailure(error: unknown, hadToken: boolean, opening = false): GateState | undefined {
  const status = error instanceof StudioClientError || error instanceof StudioStreamRefused ? error.status : undefined;
  // omega serve with a project sign-in expects a project identity: the page then asks for a sign-in, not for a server's key.
  // One that does not say what it expects says "No valid project identity" (agent-server serve/auth/credential-refusal.ts), or, older,
  // that the request carries "no valid identity".
  const refusal = error instanceof Error ? refusalOf(error) : undefined;
  const served = refusal !== undefined && (refusal.expects === "project_identity"
    || (refusal.expects === undefined && /no valid (?:project )?identity/i.test(refusal.message)));
  const via = refusal === undefined || served ? undefined : serverOfRefusal(refusal.message, refusal.expects);
  const shared = refusal !== undefined && refusedOnSharedLink(refusal.message);
  const named = { ...(shared ? { shared } : {}), ...(served ? { served } : {}), ...(via === undefined ? {} : { via }) };
  if (status === 401) return hadToken ? { kind: "rejected", ...named } : { kind: "no-token", ...named };
  // A 403 on opening Studio (the first request) is a signed-in caller the server gives no access; any other 403 belongs to its request.
  if (status === 403 && opening) return { kind: "forbidden" };
  // fetch rejects with a TypeError when nothing answered (refused, reset, offline).
  if (error instanceof TypeError) return { kind: "unreachable" };
  return undefined;
}
