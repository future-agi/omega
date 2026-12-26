// What the reconnect page says (STUDIO-10X §6.1): one concern, pure. Each state is the answer to a real request
// (gate.ts): a tab with no key or an old one, a server that does not answer, or a page and server that speak
// different protocols. Words name what to do next; nothing here claims what omega dev cannot do. omega dev in a terminal
// opens Studio again with its current key when o is pressed there (lane L5, cli dev-keys-input.ts); output that is not
// a terminal has no o, and its link holds `<key>`, so a tab without the key, or with an old one, names the key file and
// a command that prints a working link first (key-facts-copy.ts), then the paste field, then o. The field takes the printed
// link or the Studio key pasted alone (its key is in .omega/studio.key, cli dev-key.ts STUDIO_KEY_FILE), and the card gives
// ways to get them that need no terminal on this machine: a copyable command that prints the key file, and a line for
// another device. o does nothing for omega dev run in the background, so it is said as one option after the field. A restarted omega
// dev keeps its port and its per-project key (OD-1), and the page asks every 2 s, so the stopped banner says the page
// reconnects by itself; a server that does not answer at all says to start it. The banner names the server the page reached
// (connection.ts server): omega serve's reconnects with the same server token, and omega dev's words are said only on omega dev.

import type { GateKind, ServerKind } from "./gate.js";

// A page that cannot tell which server refused it (the refusal names none) asks for the link or key and says nothing about
// a terminal key or a start command that may not exist there.
export const NEUTRAL_TITLE = "Studio needs its key.";
export const NEUTRAL_BODY = "Paste the Studio link or key to open it.";
export const NEUTRAL_KEY_LABEL = "The Studio link or key";
export const NEUTRAL_KEY_PLACEHOLDER = "Paste the Studio link or key";
// omega serve has no o key and prints no link. Its --token-file or OMEGA_SERVE_TOKEN may hold only the token's sha256: digest
// (agent-server serve/token.ts; omega deploy gives its containers the digest), so the card asks for the token itself and names no variable.
// Its title is the key card's (serve-title.ts), so every serve gate shows the same words.
export { SERVE_TITLE } from "./serve-title.js";
export const SERVE_BODY = "Paste the server token itself: the one your operator gave you, or the one omega serve wrote to the file given to --token-file. A sha256: digest is not the token.";
export const SERVE_KEY_LABEL = "The server token";
/** Short, so a 390 px phone shows it whole beside Show. */
export const SERVE_KEY_PLACEHOLDER = "Server token";
export const SERVE_REJECTED = "That server token was not accepted. Check it and paste it again.";
/** The token this tab signed in with, refused afterwards in the same page load: the server's token changed, nobody pasted anything. */
export const SERVE_TOKEN_CHANGED = "omega serve did not accept the token this tab signed in with: its server token changed. Paste the current server token.";
/** The card's title over that refusal (in the same page load, or after a reload with the token from this tab's slot). */
export const SERVE_CHANGED_TITLE = "The server token changed.";
export const SERVE_EMPTY = "Paste the server token first.";
export const SERVE_NOT_A_TOKEN = "That is not a server token.";
/** A pasted sha256: digest: said for what it is, with where the token is in words of the flag (the server names no path). */
export const SERVE_DIGEST_REFUSED = "That is a sha256: digest, not the server token. Paste the token itself, as omega serve wrote it to the file given to --token-file.";
/** A sha256: digest of a token (agent-server serveTokenDigest's form). */
export const isTokenDigest = (text: string): boolean => /^sha256:[0-9a-f]{64}$/i.test(text.trim());
/** A key the server refused: neutral words on every card (the page cannot tell an old key from one never issued). */
export const REJECTED_KEY = "That key was not accepted. Check it and paste it again.";
export const DEV_KEY_LABEL = "The link omega dev printed or the Studio key";
/** Short, so a 390 px phone shows it whole beside Show. */
export const DEV_KEY_PLACEHOLDER = "Studio link or key";
/** omega dev's key this tab signed in with, refused afterwards in the same page load (its key file changed). */
export const DEV_KEY_CHANGED = "omega dev did not accept the key this tab signed in with: its Studio key changed. Paste the current Studio key or the link omega dev printed.";
export const DEV_CHANGED_TITLE = "The Studio key changed.";
/** The key lives in this tab's sessionStorage (token.ts tabStorage): a reload keeps it, another tab or window does not. */
export const TAB_ONLY_LINE = "This tab stays signed in when reloaded. A new tab or window asks again.";
/** Framed by a host the key lives in the page's memory only (token.ts keyStorage). */
export const EMBED_MEMORY_LINE = "Studio keeps the key only while this page is open. A reload asks again.";

export const RECONNECT_TITLE = "This tab lost its connection to omega dev.";
// A page that never had a key says how to get one; omega dev keeps it in the project, owner-only (dev-key.ts writes it 0600).
export const DEV_NO_KEY_TITLE = "Studio needs the Studio key to open.";
export const DEV_NO_KEY_BODY = "Open or paste the link omega dev printed, or paste the Studio key.";
// A key that never worked (a wrong link key) is not a lost connection: that card keeps the no-key words. Every refused-key card names the key file.
export const RECONNECT_BODY = "Then open the link it prints, or paste it here. In a terminal running omega dev, pressing o opens Studio too.";
/** The key file, beside a command that prints it (copied with its chip; run in the project). */
export const DEV_KEY_FILE_LINE = "omega dev keeps the Studio key in .omega/studio.key in the project, owner-only. Print the Studio key to paste here:";
export const KEY_COMMAND = "cat .omega/studio.key";
/** Only omega dev's own terminal opens Studio on o, so it is one option, after the field (the words the page-token e2e reads). */
export const PRESS_O_LINE = "Press o in the terminal running omega dev to open Studio again, or paste the link it printed here.";
export const OTHER_DEVICE_LINE = "On another device? Paste the link omega dev printed, or the Studio key, here.";
export const NOT_RUNNING_TITLE = "Studio isn't running on this port.";
export const NOT_RUNNING_BODY = "Start it in your project, then open the link it prints.";
/** The banner a printed link with another key raises in a tab whose own key holds a ready connection. */
export const KEY_OFFER = "This link carries another key for omega dev. This tab keeps its own key unless you use the link's key.";
export const STOPPED_BANNER = "omega dev stopped. Restart it; this page reconnects by itself.";
export const OFFLINE_STATUS = "Connection lost. Reconnecting…";
/** omega serve keeps its token while it is given the same token (--token-file or OMEGA_SERVE_TOKEN), so a restart with it reconnects. */
export const SERVE_STOPPED_BANNER = "omega serve stopped. Restart it with the same server token; this page reconnects by itself.";
export const NEUTRAL_STOPPED_BANNER = "The server stopped. Restart it; this page reconnects by itself.";
/** The banner on a page opened by a shared link: whoever reads it has nothing to restart. */
export const SHARED_STOPPED_BANNER = "Studio is not answering now. This page tries again by itself.";
/** The card of a shared link that opens nothing: the reader has no project and no terminal here, so it holds no key, command or field. */
export const SHARED_LINK_TITLE = "This link does not open Studio.";
export const SHARED_LINK_BODY = "Ask the person who sent you this link for a new one.";
/** The stopped banner for the server the page reached: omega dev's words only on omega dev. */
export function stoppedBanner(server: ServerKind | undefined): string {
  return server === "dev" ? STOPPED_BANNER : server === "serve" ? SERVE_STOPPED_BANNER : NEUTRAL_STOPPED_BANNER;
}
/** Before any server answered, the page cannot tell which one it is. */
export const CONNECTING = "Connecting to Studio…";
export const START_COMMAND = "omega dev";
export const NOT_A_LINK = "That is not a Studio link or Studio key.";
/** An empty or whitespace submit asks for what the field asks for: omega dev's card for the link or key; a host frame's for its Studio key. */
export const DEV_EMPTY = "Paste the Studio link or key first.";
export const EMBED_EMPTY = "Paste the Studio key first.";
export const PASTE_FIRST = "Paste the Studio link or key first.";
export const NEUTRAL_NOT_A_LINK = "That is not a Studio link or key.";
/** A #t= link whose token the page could not take (not a key's shape): the card says so rather than nothing. */
export const LINK_NOT_ACCEPTED = "That link's token was not accepted.";
export const OLD_KEY = REJECTED_KEY;
export const SKEW_TITLE = "Studio and omega dev don't match";

/**
 * A key this tab had kept (a reload, or a 401 after the page was shown) that the server refuses, with nothing pasted: it stopped
 * working, so the card says so by the project it opened, rather than asking to check a key nobody typed.
 */
export function keptKeyRefused(project: string | undefined): string {
  return project === undefined ? "The key this tab was using is no longer accepted." : `Your key for ${project} is no longer accepted.`;
}

/** The next step after a refusal, in the card's own term for its credential. */
export const NEXT_STEP_ACCESS_KEY = "If it still fails, ask your operator for a new access key.";
export const NEXT_STEP_SERVER_TOKEN = "If it still fails, ask your operator for a new server token.";
export const NEXT_STEP_KEY = "If it still fails, ask your operator for a new key.";

/** How often a page that cannot reach omega dev asks again. */
export const RECONNECT_POLL_MS = 2_000;

/** What the page shows for a gate: the full reconnect card, or (over a page already shown) the stopped banner. */
export type ReconnectLook = "none" | "card" | "banner" | "connecting" | "offline";

export function reconnectLook(kind: GateKind, overlay: boolean): ReconnectLook {
  if (kind === "ready") return "none";
  if (kind === "checking") return "connecting";
  if (kind === "offline") return "offline";
  if (kind === "unreachable" && overlay) return "banner";
  return "card";
}

export function skewBody(serverVersions: readonly string[]): string {
  return `This page speaks Studio protocol 1.0; this omega dev speaks ${serverVersions.join(", ") || "none"}. Start omega dev again and open the link it ` +
    "prints, so the page and the server come from the same Omega.";
}

// Framed by a host (omega-embed/1, the Future AGI Studio tab), "press o" would open Studio outside the host, so the card
// asks for this project's key or the Open in Future AGI link instead. Words approved by site claims gates CP
// (activation-001, approvals 34ec96a8) and CP2 (09813e0c); used only when framed.
export const EMBED_RECONNECT_TITLE = "Studio needs omega dev's key.";
export const EMBED_RECONNECT_BODY = "Paste the key from this project's .omega/studio.key file. If omega dev printed an Open in Future AGI link for this server, you can paste that instead.";
export const EMBED_OLD_KEY = "omega dev did not accept that key. Paste this project's current Studio key or a link containing it.";
export const EMBED_KEY_PLACEHOLDER = "Paste the Studio key or an Open in Future AGI link";
export const EMBED_KEY_LABEL = "The Studio key or an Open in Future AGI link";

// Studio behind omega serve with a project sign-in (the server's authenticate function): the page asks for the access key the operator
// gave, not omega dev's, and a signed-in caller the server gives no access is told who can change that.
export const SIGNIN_TITLE = "You're not signed in to this server.";
export const SIGNIN_BODY = "This server asks who you are before it shows Studio. Paste the access key your operator gave you, or open the link they sent.";
export const SIGNIN_OLD_KEY = "That access key was not accepted. Check it and paste it again.";
export const SIGNIN_EMPTY = "Paste your access key first.";
export const SIGNIN_NOT_A_KEY = "That is not an access key or a Studio link.";
export const FORBIDDEN_TITLE = "This server did not give you access to Studio.";
export const FORBIDDEN_BODY = "You are signed in, but your access does not include Studio. Ask the operator or a project admin to give you access " +
  "(Opening a served Studio, in the Studio README, names the permissions).";
// The sign-in page this tab reloads into after the caller popover's Sign out (signed-out.ts).
// Each card names its own credential: a sign-in's access key, omega serve's server token, omega dev's Studio key, or (a server the
// page cannot name) a key.
export const SIGNED_OUT = "You signed out. To sign back in, open your Studio link again or paste your key below.";
export const SIGNIN_SIGNED_OUT = "You signed out. To sign back in, open the link your operator sent or paste your access key below.";
export const SERVE_SIGNED_OUT = "You signed out. To sign back in, paste the server token below.";
export const DEV_SIGNED_OUT = "You signed out. To sign back in, open your Studio link again or paste the Studio key below.";
