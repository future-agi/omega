// The caller `GET /studio/v1/info` names under `omega serve`: one concern. Only values the serve front set after it
// authenticated the request are read (x-omega-actor and x-omega-auth-user, both stripped from clients and honoured only on
// the token-gated listener); a request carrying neither names nobody. Never a key value, token, hash or email (a named user's
// id that holds an "@" is left out).

import { STUDIO_CALLER_ABILITIES, STUDIO_CALLER_MAY_HEADER, STUDIO_CALLER_NAME_MAX, STUDIO_LOCAL_ACTOR, type StudioCaller, type StudioCallerAbility } from "@omega/studio-protocol";
import type { StudioRouteContext } from "../routes/route.js";
import { studioServerAuthUser } from "./auth-user.js";
import { studioReceiptActor } from "./receipt-actor.js";

/** What a deployment token and the platform's service identity are called; they have no display name of their own. */
const TOKEN_NAME = "Deployment token";
const SERVICE_NAME = "Platform service";

const UNSAFE = /[\p{C}\p{Zl}\p{Zp}]/gu;

/** Control, format (bidirectional) and line-separator characters written out as \uXXXX, then at most 64 characters (a cut ends in …). */
export function callerDisplayName(raw: string): string {
  const written = raw.replace(UNSAFE, (char) => `\\u${char.codePointAt(0)!.toString(16).padStart(4, "0")}`).trim();
  const chars = [...written];
  return chars.length <= STUDIO_CALLER_NAME_MAX ? written : `${chars.slice(0, STUDIO_CALLER_NAME_MAX - 1).join("")}…`;
}

function callerMay(context: Pick<StudioRouteContext, "req">): readonly StudioCallerAbility[] | undefined {
  const raw = context.req.headers[STUDIO_CALLER_MAY_HEADER];
  if (typeof raw !== "string" || raw.length > 2048) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    return STUDIO_CALLER_ABILITIES.filter((ability) => parsed.includes(ability));
  } catch { return undefined; }
}

const named = (name: string, kind: StudioCaller["kind"], extra: Partial<StudioCaller> = {}): StudioCaller | null => {
  const shown = callerDisplayName(name);
  return shown === "" ? null : { name: shown, kind, ...extra };
};

/** The caller of THIS request, or null when the front verified none. Call only in serve mode. */
export function studioCaller(context: Pick<StudioRouteContext, "req" | "state" | "tokenAccepted">): StudioCaller | null {
  if (context.tokenAccepted !== true) return null;
  const may = callerMay(context);
  const extra: Partial<StudioCaller> = may === undefined ? {} : { may };
  const actor = studioReceiptActor(context);
  if (actor === STUDIO_LOCAL_ACTOR || actor === "user") return null;
  if (actor === "token") return named(TOKEN_NAME, "key", extra);
  if (actor === "service") return named(SERVICE_NAME, "service", extra);
  if (actor.startsWith("dispatch:")) return named(actor, "key", extra);
  if (!actor.startsWith("user:")) return null;
  const id = actor.slice(5);
  const user = studioServerAuthUser(context);
  // The display name counts only when it belongs to the very identity the actor names.
  const display = user !== undefined && user.identity === id ? user.display?.name : undefined;
  if (display === undefined) return named(id, "user", { ...extra, unnamed: true });
  // A named user's principal id, written like the name; an id that reads as an email address is left out.
  const shownId = id.includes("@") ? "" : callerDisplayName(id);
  return named(display, "user", shownId === "" ? extra : { id: shownId, ...extra });
}
