/**
 * Login-wall detection for the workspace browser take-over (BROWSER-TAKEOVER PRD §4.1).
 *
 * A login/2FA/CAPTCHA wall is detected two ways, OR'd:
 *   (a) the post-navigation URL matches a sign-in pattern (`/login`, `/checkpoint`, `accounts.google.com`,
 *       `oauth`, …) — a structural signal that survives localization; and
 *   (b) the page's visible text trips the `credential_prompt` class of the deterministic content screen
 *       ({@link screenBrowserContent}: "enter your password" / "one-time code" / "verify your identity"),
 *       the same always-on floor that escalates credential-bearing pages to approval.
 *
 * The result is EVIDENCE, not a keystroke: on a hit the caller opens the take-over window and hands the
 * page to the human — it NEVER types anything. A host may add an explicit sign-in request tool as a third
 * trigger that does not depend on this heuristic; none ships in this repository (PRD §6: URL+regex miss
 * novel/localized flows; the escalation only ever ASKS, never fabricates a login). This module has NO browser-driver
 * dependency (it screens text + a URL) so both the Playwright provider and the hermetic workspace toolkit
 * import it from `@omega/core`.
 *
 * @module harness-os/agent-browser/login-detect
 */

import { screenBrowserContent } from "./content-screen.js";

/** A detected login wall: which signals fired, plus the login URL to surface for the take-over. */
export interface LoginWallDetection {
  readonly detected: true;
  /** The URL the human should complete the sign-in on (the current page URL). */
  readonly loginUrl: string;
  /** True when the URL matched a sign-in pattern. */
  readonly urlMatch: boolean;
  /** The credential-prompt detector ids that fired on the page text (empty when only the URL matched). */
  readonly contentDetectors: readonly string[];
}

/** No login wall detected on this observation. */
export interface NoLoginWall {
  readonly detected: false;
}

export type LoginWallResult = LoginWallDetection | NoLoginWall;

/** The signals a detection runs over: the resolved URL and the page's visible text. */
export interface LoginWallInput {
  readonly url: string;
  readonly textPreview?: string;
}

/**
 * URL fragments that mark a sign-in / 2FA / SSO / OAuth wall. Matched case-insensitively against the
 * full URL so both host (`accounts.google.com`, `login.microsoftonline.com`) and path (`/login`,
 * `/checkpoint`, `/oauth/authorize`) signals fire. Deliberately conservative common shapes; a host-supplied
 * sign-in request tool, if the host adds one, is the escape hatch for anything these miss.
 */
const LOGIN_URL_PATTERNS: readonly RegExp[] = [
  /\/login(?:[/?#]|$)/i,
  /\/signin(?:[/?#]|$)/i,
  /\/sign-in(?:[/?#]|$)/i,
  /\/log-?in(?:[/?#]|$)/i,
  /\/auth(?:[/?#]|$)/i,
  /\/authorize(?:[/?#]|$)/i,
  /\/oauth(?:[0-9]|[/?#]|$)/i,
  /\/sso(?:[/?#]|$)/i,
  /\/checkpoint(?:[/?#]|$)/i,
  /\/session\/new(?:[/?#]|$)/i,
  /\/account\/login/i,
  /\/u\/login/i, // auth0 universal login
  /accounts\.google\.com/i,
  /login\.microsoftonline\.com/i,
  /appleid\.apple\.com/i,
  /\/i\/flow\/login/i, // x/twitter
  /\/authwall/i // linkedin
];

/** True iff `url` looks like an http(s) sign-in / 2FA / SSO / OAuth wall. */
export function urlLooksLikeLogin(url: string): boolean {
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) {
    return false;
  }
  return LOGIN_URL_PATTERNS.some((pattern) => pattern.test(url));
}

/**
 * Detect a login wall on a browser observation. OR of the URL heuristic and the `credential_prompt`
 * content-screen class. Returns a discriminated result so the caller can branch without re-checking, and
 * carries the fired signals for the take-over receipt / audit. A non-web / empty URL never detects.
 */
export function detectLoginWall(input: LoginWallInput): LoginWallResult {
  const url = typeof input.url === "string" ? input.url : "";
  if (!/^https?:\/\//i.test(url)) {
    return { detected: false };
  }
  const urlMatch = urlLooksLikeLogin(url);
  const contentDetectors =
    typeof input.textPreview === "string" && input.textPreview.length > 0
      ? screenBrowserContent(input.textPreview)
          .filter((finding) => finding.class === "credential_prompt")
          .map((finding) => finding.detector)
      : [];
  if (!urlMatch && contentDetectors.length === 0) {
    return { detected: false };
  }
  return { detected: true, loginUrl: url, urlMatch, contentDetectors };
}
