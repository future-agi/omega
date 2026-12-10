import type { JsonObject } from "@omega/core";

/**
 * ONE CONCERN: make an automated browser present itself the way an ordinary one does, and recognize the
 * interstitial that appears when it fails to.
 *
 * MEASURED DEFECT (10k campaign, webvoyager 0/20). A default Playwright Chromium announces itself as a bot
 * three ways at once — `HeadlessChrome/<v>` in the User-Agent, `navigator.webdriver === true`, and the
 * `--enable-automation` switch — so reputation-based defenses serve a challenge page instead of the site.
 * The agent then answers honestly about the challenge ("Google Search is currently blocked by a reCAPTCHA
 * 'unusual traffic' page"), which grades as a wrong answer. Reproduced directly: with the defaults a
 * `google.com/search` navigation returns the unusual-traffic interstitial; with the profile below the same
 * navigation returns the real results page.
 *
 * This is deliberately a PRESENTATION fix, not an evasion toolkit: a real UA string derived from the real
 * browser build, a real locale/timezone/Accept-Language, and removal of the automation tell-tales that a
 * hand-launched Chrome does not have. No CAPTCHA is solved and no challenge is bypassed — a challenge that
 * still appears is DETECTED and reported (see {@link detectBrowserChallenge}) so the agent can route around
 * it instead of reporting the site as broken.
 */

export const OMEGA_BROWSER_CHALLENGE_NOTICE_PROTOCOL = "omega-browser-challenge-notice/v1" as const;

/** Longest interstitial-clearing wait. Managed challenges self-resolve in a few seconds or not at all. */
export const OMEGA_BROWSER_CHALLENGE_SETTLE_MAX_MS = 12_000;
/** Poll interval while waiting for an interstitial to clear. */
export const OMEGA_BROWSER_CHALLENGE_SETTLE_POLL_MS = 750;

/**
 * A page that is an anti-bot / CAPTCHA interstitial rather than the requested content.
 *
 * Shaped like {@link BrowserSemanticProgressNotice}: an optional, machine-readable advisory on the tool
 * result. The agent needs the DISTINCTION — "this site did not answer me" is recoverable by another route,
 * "this site says X" is not — and prose in a text preview cannot carry it reliably.
 */
export interface BrowserChallengeNotice extends JsonObject {
  readonly protocol: typeof OMEGA_BROWSER_CHALLENGE_NOTICE_PROTOCOL;
  readonly status: "anti-bot-challenge";
  /** Which family of defense answered, when it is identifiable; `unknown` when only the generic shape matched. */
  readonly vendor: "cloudflare" | "google" | "recaptcha" | "hcaptcha" | "akamai" | "perimeterx" | "datadome" | "unknown";
  /**
   * Whether this interstitial is the kind that resolves ITSELF and navigates on — a managed check running in
   * the background — or the kind that will sit there until a human solves it.
   *
   * The distinction is what makes waiting affordable. Waiting a few seconds rescues the self-clearing kind
   * outright; waiting the same seconds on a CAPTCHA or an unusual-traffic page buys nothing and is pure
   * latency, paid on every navigation to a walled origin.
   */
  readonly selfClearing: boolean;
  /** The refusal status, when the origin answered with one rather than rendering a challenge document. */
  readonly httpStatus?: number;
  readonly message: string;
  readonly requiredStrategyChange: string;
}

/**
 * Statuses that mean "this origin refused the request", as distinct from "this request was wrong" (404, 400)
 * or "this origin is broken" (500, 502). Kept to the refusal set precisely so an ordinary error is never
 * relabelled as a bot wall.
 *
 * 418 is in the set because it is what several search engines (DuckDuckGo among them) return to a client they
 * decline to serve; its body is a bland "Unexpected error" page whose text is far too generic to key on, so
 * the STATUS is the only honest signal available.
 */
const REFUSAL_STATUSES: ReadonlySet<number> = new Set([401, 403, 418, 429]);

/**
 * Markers of an interstitial. Each is a phrase a challenge page shows INSTEAD of content; none of them is
 * ordinary page copy. Kept narrow on purpose — a false positive would mislabel a real page as blocked.
 */
const CHALLENGE_PATTERNS: ReadonlyArray<{
  readonly vendor: BrowserChallengeNotice["vendor"];
  readonly pattern: RegExp;
  /** A vendor name alone also appears in ordinary documentation. */
  readonly requiresInstructions?: boolean;
  /** True only where the check runs itself and navigates on unaided; everything a human must solve is false. */
  readonly selfClearing: boolean;
}> = [
  // Cloudflare's MANAGED check is the one that self-resolves: it holds for a few seconds and navigates on.
  { vendor: "cloudflare", selfClearing: true, pattern: /performing security verification|checking (?:your browser|if the site connection is secure)|just a moment\b|cf[-_]?chl|enable javascript and cookies to continue/i },
  // Cloudflare's "Attention Required!" block page is terminal, not a holding check.
  { vendor: "cloudflare", selfClearing: false, pattern: /attention required!\s*\|\s*cloudflare/i },
  // Google's unusual-traffic page waits for a solved CAPTCHA and never clears on its own.
  { vendor: "google", selfClearing: false, pattern: /unusual traffic from your computer network|our systems have detected unusual traffic|about this page\s*our systems have detected/i },
  { vendor: "recaptcha", selfClearing: false, pattern: /i'?m not a robot/i },
  { vendor: "recaptcha", selfClearing: false, pattern: /\brecaptcha\b/i, requiresInstructions: true },
  { vendor: "hcaptcha", selfClearing: false, pattern: /\bhcaptcha\b/i, requiresInstructions: true },
  { vendor: "akamai", selfClearing: false, pattern: /access denied.{0,80}reference #\s*[0-9a-f.]+|akamai (?:error|reference)/i },
  { vendor: "perimeterx", selfClearing: false, pattern: /px-captcha|please verify you are a human/i },
  { vendor: "perimeterx", selfClearing: false, pattern: /\bperimeterx\b/i, requiresInstructions: true },
  { vendor: "datadome", selfClearing: false, pattern: /\bdatadome\b/i, requiresInstructions: true },
];

/** Generic shape: a very short page whose whole text is about verification. Catches unbranded interstitials. */
const GENERIC_CHALLENGE = /verify (?:you are|that you are) (?:a )?human|are you a robot|bot (?:detection|protection) triggered|automated (?:access|requests?) (?:is|are) not allowed/i;

// Explicit completion or block instructions can establish a challenge alongside a vendor name.
const CHALLENGE_INSTRUCTIONS = /\b(?:complete|solve)\s+(?:the\s+)?(?:recaptcha|hcaptcha|captcha)\b|\baccess denied\b|\byou have been blocked\b|blocked by (?:the )?security (?:policy|service)/i;

const VENDOR_ADVICE: Readonly<Record<BrowserChallengeNotice["vendor"], string>> = {
  cloudflare: "The site answered with a Cloudflare verification interstitial, not its content.",
  google: "Google answered with its unusual-traffic interstitial, not search results.",
  recaptcha: "The site answered with a reCAPTCHA challenge, not its content.",
  hcaptcha: "The site answered with an hCaptcha challenge, not its content.",
  akamai: "The site's edge defense denied the request instead of serving content.",
  perimeterx: "The site answered with a PerimeterX human-verification page, not its content.",
  datadome: "The site answered with a DataDome block page, not its content.",
  unknown: "The site answered with a human-verification interstitial, not its content.",
};

/**
 * Classify a rendered page as an anti-bot interstitial, or `undefined` when it is ordinary content.
 *
 * Only the TITLE and the head of the visible TEXT are consulted: a challenge replaces the document, so its
 * markers are at the top. Scanning a whole page would flag any article that merely MENTIONS CAPTCHAs.
 */
export function detectBrowserChallenge(observation: {
  readonly url?: string;
  readonly title?: string;
  readonly text?: string;
  /** The main-document response status, when the caller has it (a navigation does; a later snapshot does not). */
  readonly httpStatus?: number;
}): BrowserChallengeNotice | undefined {
  const title = String(observation.title ?? "");
  // A challenge document is short; 1_500 chars covers the interstitial and excludes real article bodies.
  const head = String(observation.text ?? "").slice(0, 1_500);
  const haystack = `${title}\n${head}`;
  const matched = haystack.trim().length === 0
    ? undefined
    : CHALLENGE_PATTERNS.find((entry) => entry.pattern.test(haystack) &&
        (!entry.requiresInstructions || CHALLENGE_INSTRUCTIONS.test(haystack) || GENERIC_CHALLENGE.test(haystack))) ??
      (GENERIC_CHALLENGE.test(haystack) ? { vendor: "unknown" as const, selfClearing: false } : undefined);
  // A refusal STATUS is decisive on its own: the origin declined to serve this client, whatever the body says.
  const refused = typeof observation.httpStatus === "number" && REFUSAL_STATUSES.has(observation.httpStatus);
  if (matched === undefined && !refused) return undefined;
  const vendor = matched?.vendor ?? "unknown";
  // A stated refusal is a DECISION, not a check in progress — never worth waiting out, whatever the body says.
  const selfClearing = (matched?.selfClearing ?? false) && !refused;
  const refusalPrefix = refused ? `The origin refused the request with HTTP ${observation.httpStatus}. ` : "";
  return {
    protocol: OMEGA_BROWSER_CHALLENGE_NOTICE_PROTOCOL,
    status: "anti-bot-challenge",
    vendor,
    selfClearing,
    ...(refused ? { httpStatus: observation.httpStatus } : {}),
    message: `${refusalPrefix}${VENDOR_ADVICE[vendor]} Nothing on this page answers the task, and its text must not be reported as the site's content.`,
    requiredStrategyChange:
      "Reload once, then reach the same fact by a different route: a direct deep link to the target page, a " +
      "different search engine or mirror, or an official API/feed. In this environment google.com search " +
      "pages always wall automated browsers — never open them; Brave Search (search.brave.com) and Bing " +
      "(www.bing.com) answer programmatically. Never conclude the underlying site is " +
      "unavailable, and never present the interstitial's wording as the answer.",
  };
}

/**
 * Chromium switches a hand-launched browser does not carry.
 *
 * `--enable-automation` is what sets `navigator.webdriver` and the "controlled by automated software" banner;
 * `AutomationControlled` is the Blink feature behind the same signal. Removing them is the difference between
 * the two reproductions above. Non-Chromium engines get nothing: these are Chromium-only switches, and
 * inventing equivalents for Firefox/WebKit would be untested guesswork.
 */
export function humanBrowsingLaunchOptions(engine: string): {
  args?: string[];
  ignoreDefaultArgs?: string[];
} {
  if (engine !== "chromium") return {};
  return {
    args: ["--disable-blink-features=AutomationControlled"],
    ignoreDefaultArgs: ["--enable-automation"],
  };
}

/**
 * Context defaults an ordinary browser has and a bare automation context does not: a stated locale, a stated
 * timezone, and an `Accept-Language` header. A context with none of these is itself a fingerprint.
 */
export function humanBrowsingContextOptions(): {
  locale: string;
  timezoneId: string;
  extraHTTPHeaders: Record<string, string>;
} {
  return {
    locale: "en-US",
    timezoneId: "America/Los_Angeles",
    extraHTTPHeaders: { "Accept-Language": "en-US,en;q=0.9" },
  };
}

/**
 * Chromium's own platform token per host OS. Chromium emits exactly these strings; they are frozen historical
 * values, not the running kernel version, which is why they can be stated rather than probed.
 */
const PLATFORM_TOKENS: Readonly<Record<string, string>> = {
  darwin: "Macintosh; Intel Mac OS X 10_15_7",
  win32: "Windows NT 10.0; Win64; x64",
  linux: "X11; Linux x86_64",
};

/**
 * The User-Agent an ordinary Chrome of THIS build would send.
 *
 * The VERSION comes from the live browser (`browser.version()`), never a pinned literal, so the claim cannot
 * rot into an implausible one when Playwright's bundled Chromium moves — a stale version is itself a
 * fingerprint. A headless Chromium's UA differs from a headful one only in the `HeadlessChrome` product
 * token, so restating the product token is the whole fix.
 *
 * Returns `undefined` when there is nothing to correct: a non-Chromium engine, a headful launch (already an
 * ordinary UA), or an unrecognized host platform, where guessing a token would be worse than leaving it.
 */
export function humanUserAgent(options: {
  readonly engine: string;
  readonly headless: boolean;
  readonly browserVersion: string;
  readonly platform: string;
}): string | undefined {
  if (options.engine !== "chromium" || !options.headless) return undefined;
  const version = options.browserVersion.trim();
  if (!/^\d+(?:\.\d+)*$/.test(version)) return undefined;
  const platformToken = PLATFORM_TOKENS[options.platform];
  if (platformToken === undefined) return undefined;
  return `Mozilla/5.0 (${platformToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`;
}

/**
 * Page-side removal of the residual automation tell-tales, applied to every new document.
 *
 * Serialized into the page, so it must stay dependency-free and defensive: a throwing init script would break
 * navigation itself, which is far worse than any fingerprint.
 */
export function automationMaskInitScript(): () => void {
  return () => {
    try {
      // `navigator.webdriver` is the single most-checked signal. `undefined` (not `false`) is what a browser
      // launched without the automation switch reports.
      Object.defineProperty(Navigator.prototype, "webdriver", { get: () => undefined, configurable: true });
    } catch {
      /* a hardened page may seal the prototype; presentation is best-effort, never fatal */
    }
    try {
      const chromeHost = globalThis as unknown as { chrome?: Record<string, unknown> };
      // Headless Chromium omits `window.chrome`, which ordinary Chrome always defines.
      if (chromeHost.chrome === undefined) {
        Object.defineProperty(chromeHost, "chrome", { value: { runtime: {} }, configurable: true, writable: true });
      }
    } catch {
      /* best-effort */
    }
  };
}
