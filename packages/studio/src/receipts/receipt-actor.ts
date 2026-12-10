import { runRecordActorDisplay, STUDIO_LOCAL_ACTOR, type RunRecordActor } from "@omega/studio-protocol";
import type { StudioRouteContext } from "../routes/route.js";

/** Serve's private, token-gated listener receives this header only from the authenticated front proxy. */
export function studioReceiptActor({ req, state }: Pick<StudioRouteContext, "req" | "state">): string {
  if (state.identity?.mode !== "serve") return STUDIO_LOCAL_ACTOR;
  const actor = req.headers["x-omega-actor"];
  // Five characters for 'user:' plus the front's maximum 200-character id; never coerce arrays or controls.
  if (typeof actor !== "string") {
    return STUDIO_LOCAL_ACTOR;
  }
  // Node joins duplicate custom headers into one string; do not mistake that for one authenticated actor.
  const raw = req.rawHeaders ?? [];
  let count = 0;
  for (let index = 0; index < raw.length; index += 2) if (raw[index]!.toLowerCase() === "x-omega-actor") count += 1;
  if (count > 1) return STUDIO_LOCAL_ACTOR;
  if (actor.startsWith("dispatch.v1.")) {
    try {
      const sub = JSON.parse(Buffer.from(actor.slice(12), "base64url").toString("utf8"));
      if (typeof sub === "string" && sub && [...sub].length <= 128 && !/[:\p{Cc}]/u.test(sub)) return `dispatch:${sub}`;
    } catch { /* Malformed private carrier. */ }
    return STUDIO_LOCAL_ACTOR;
  }
  return !actor || actor.length > 205 || actor !== actor.trim() || /[^\x20-\x7e]/.test(actor) ? STUDIO_LOCAL_ACTOR : actor;
}

/**
 * The run record's actor for a receipt actor (studioReceiptActor): the deployment token and the platform's service identity
 * are operators named by their role, a signed-in user is named by the principal id the front sent (not the display name it
 * verified), a dispatch caller is an operator named by its subject, and anyone else (`local`, a bare `user`) is a user. Each
 * display goes through runRecordActorDisplay, so an email, a token-like value or a path shows the kind's own word.
 */
export function studioRunRecordActor(actor: string): RunRecordActor {
  if (actor === "token") return { kind: "operator", display: runRecordActorDisplay("operator", "deployment token") };
  if (actor === "service") return { kind: "operator", display: runRecordActorDisplay("operator", "platform service") };
  if (actor.startsWith("user:")) return { kind: "user", display: runRecordActorDisplay("user", actor.slice("user:".length)) };
  if (actor.startsWith("dispatch:")) return { kind: "operator", display: runRecordActorDisplay("operator", actor.slice("dispatch:".length)) };
  return { kind: "user", display: "user" };
}
