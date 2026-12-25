/**
 * What the browser shows after a sign-in came back to this machine. The code is exchanged after the page is sent, so
 * no page says that Omega is connected: the terminal says whether the sign-in worked.
 */
export const ANSWER_RECEIVED_PAGE =
  "Go back to your terminal. Omega finishes the sign-in there. You can close this tab.";
export const NOT_SIGNED_IN_PAGE =
  "You are not signed in. Go back to your terminal to see why and to try again. You can close this tab.";
/** For an answer with another sign-in's state: it is not used, and the sign-in that waits goes on waiting. */
export const OLD_SIGN_IN_PAGE =
  "This tab belongs to another sign-in, so Omega did not use it. Close it, then open the address your terminal shows and finish there.";

export function callbackPage(text: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Omega sign-in</title></head><body><p>${text}</p></body></html>`;
}
