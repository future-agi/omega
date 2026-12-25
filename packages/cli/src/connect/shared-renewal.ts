import { randomUUID } from "node:crypto";
import path from "node:path";
import { ownField } from "../own-fields.js";
import type { ConnectCredential, OmegaConnectStore } from "./store.js";

/**
 * One sign-in, several Omega windows. A provider that changes the refresh token at every renewal accepts the old one
 * once, so of two windows that renew the same sign-in only the first gets a token. The windows take turns: the next
 * one reads the store first and uses the token the other window stored, and renews only when there is none.
 */

/** How long a window waits for its turn. After that it renews without one, as a window did before there were turns. */
const TURN_TIMEOUT_MS = 30_000;
/** A turn older than this counts as left behind (a request that never came back). */
const TURN_STALE_MS = 30_000;

/** Names one sign-in in the credential's `meta`. A renewal keeps it; signing in again makes a new one. */
const SIGN_IN_ID = "signInId";
/** Everything a token is bound to besides the sign-in itself; a stored token bound to anything else is not used. */
const BOUND_TO = [
  "chatgptAccountId",
  "enterpriseHost",
  "gitlabInstanceUrl",
  "snowflakeAccount",
  "oauthClientId",
  "oauthTokenUrl",
] as const;

/** `credential` marked as a new sign-in, for every place where the person signs in or a sign-in is copied from another tool. */
export function asNewSignIn(credential: ConnectCredential): ConnectCredential {
  return credential.authMode === "oauth"
    ? { ...credential, meta: { ...(credential.meta ?? {}), [SIGN_IN_ID]: randomUUID() } }
    : credential;
}

/** Names the token a reused sign-in was last copied from (reuse-sync.ts). A renewal keeps it; another copy changes it. */
const COPIED_FROM = "reuseSourceFingerprint";

/**
 * True when `stored` is a renewal of the sign-in `held` came from. OpenAI names the account, and the person in it, which
 * is enough; for the others only the sign-in's own mark tells (a sign-in stored before the mark existed has none on both
 * sides). An older Omega keeps the mark when it copies another sign-in over a reused one, so the copy's source counts too.
 */
function isSameSignIn(
  stored: ConnectCredential,
  held: Pick<ConnectCredential, "vendor" | "meta">,
  heldToken: string,
): boolean {
  if (stored.authMode !== "oauth" || stored.vendor !== held.vendor) return false;
  if (BOUND_TO.some((name) => stored.meta?.[name]?.trim() !== held.meta?.[name]?.trim()))
    return false;
  if (held.meta?.["chatgptAccountId"]?.trim())
    return !differ(chatGptUserOf(stored.secret.reveal()), chatGptUserOf(heldToken));
  return (
    stored.meta?.[SIGN_IN_ID] === held.meta?.[SIGN_IN_ID] &&
    !differ(stored.meta?.[COPIED_FROM], held.meta?.[COPIED_FROM])
  );
}

/** True when `stored` is the sign-in `held` came from, renewed or not, and not one made anew, also for the same account. */
export function isThisSignIn(stored: ConnectCredential, held: ConnectCredential): boolean {
  return (
    isSameSignIn(stored, held, held.secret.reveal()) &&
    stored.meta?.[SIGN_IN_ID] === held.meta?.[SIGN_IN_ID]
  );
}

/** True when both are known and are not the same. */
function differ(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && a !== b;
}

const OPENAI_CLAIMS = "https://api.openai.com/auth";

/** The person a ChatGPT access token belongs to: all members of a workspace share its account id. */
function chatGptUserOf(accessToken: string): string | undefined {
  try {
    const claims = JSON.parse(
      Buffer.from(accessToken.split(".")[1] ?? "", "base64url").toString("utf8"),
    ) as Record<string, Record<string, unknown>>;
    const user = ownField(ownField(claims, OPENAI_CLAIMS) ?? {}, "chatgpt_user_id");
    return typeof user === "string" && user.length > 0 ? user : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Runs renewals of one held sign-in in turn with other windows. The returned function answers true when the window
 * holds a token to go on with: another window's, handed to `adopt`, or a new one from `renew`.
 */
export function sharedRenewal(window: {
  readonly store: Partial<Pick<OmegaConnectStore, "dir" | "load">>;
  readonly held: Pick<ConnectCredential, "vendor" | "meta"> & {
    readonly secret?: ConnectCredential["secret"];
  };
  readonly accessToken: () => string;
  readonly adopt: (stored: ConnectCredential) => void;
}): (renew: () => Promise<boolean>, signal?: AbortSignal) => Promise<boolean> {
  // A token this window has had is never taken back from the store: its own newer one may have failed to be stored.
  const had = new Set(window.held.secret === undefined ? [] : [window.held.secret.reveal()]);
  const readStored = async (): Promise<ConnectCredential | undefined> => {
    const stored = (await window.store.load?.().catch(() => undefined))?.credentials[
      window.held.vendor
    ];
    return stored !== undefined && isSameSignIn(stored, window.held, window.accessToken())
      ? stored
      : undefined;
  };
  const useStored = async (): Promise<boolean> => {
    const stored = await readStored();
    if (stored === undefined || had.has(stored.secret.reveal())) return false;
    window.adopt(stored);
    had.add(stored.secret.reveal());
    return stored.expiresAt === undefined || Date.now() < stored.expiresAt;
  };
  return async (renew, signal) => {
    had.add(window.accessToken());
    // A sign-in that is not in the store (a token from the environment) is shared with nobody.
    if (window.store.dir === undefined || (await readStored()) === undefined) return await renew();
    const turns = path.join(window.store.dir, `connect-renew-${window.held.vendor}.lock`);
    // A refusal can mean that a window without turns (an older Omega) was faster: look once more.
    const operation = async (): Promise<boolean> =>
      (await useStored()) || (await renew()) || (await useStored());
    let started = false;
    try {
      const { withFileLock } = await import("./core-file-lock.js");
      return await withFileLock(
        turns,
        async () => {
          started = true;
          return await operation();
        },
        {
          timeoutMs: TURN_TIMEOUT_MS,
          staleMs: TURN_STALE_MS,
          ...(signal !== undefined ? { signal } : {}),
        },
      );
    } catch (error) {
      if (started || signal?.aborted === true) throw error;
      return await operation();
    }
  };
}
