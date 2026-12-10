import { describe, expect, it } from "vitest";
import {
  OMEGA_BROWSER_CHALLENGE_NOTICE_PROTOCOL,
  detectBrowserChallenge,
  humanBrowsingContextOptions,
  humanBrowsingLaunchOptions,
  humanUserAgent,
} from "./human-browsing-profile.js";

describe("human browsing profile", () => {
  // MEASURED DEFECT (10k campaign, webvoyager 0/20): a bare automation launch announces itself as a bot and
  // reputation-based defenses answer with an interstitial instead of the site. Reproduced directly against
  // google.com/search: BLOCKED with the defaults, ordinary results with the options below.
  it("removes the Chromium automation switches that make a launch announce itself", () => {
    const options = humanBrowsingLaunchOptions("chromium");

    expect(options.args).toContain("--disable-blink-features=AutomationControlled");
    // `--enable-automation` is what sets navigator.webdriver and the automation banner.
    expect(options.ignoreDefaultArgs).toContain("--enable-automation");
  });

  it("invents no switches for engines that do not have them", () => {
    // These are Chromium-only. Guessing Firefox/WebKit equivalents would be untested and could break a launch.
    expect(humanBrowsingLaunchOptions("firefox")).toEqual({});
    expect(humanBrowsingLaunchOptions("webkit")).toEqual({});
  });

  it("states the locale, timezone and Accept-Language an ordinary browser sends", () => {
    // A context that declares NONE of these is itself a fingerprint.
    expect(humanBrowsingContextOptions()).toEqual({
      locale: "en-US",
      timezoneId: "America/Los_Angeles",
      extraHTTPHeaders: { "Accept-Language": "en-US,en;q=0.9" },
    });
  });

  describe("user agent", () => {
    it("restates the headless product token using the LIVE browser version", () => {
      const userAgent = humanUserAgent({
        engine: "chromium",
        headless: true,
        browserVersion: "149.0.7827.55",
        platform: "darwin",
      });

      expect(userAgent).toBe(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) " +
        "Chrome/149.0.7827.55 Safari/537.36",
      );
      // The version is never pinned in source: a stale version claim is itself a fingerprint.
      expect(userAgent).not.toMatch(/HeadlessChrome/);
    });

    it("uses each host platform's own Chromium token", () => {
      const forPlatform = (platform: string): string | undefined =>
        humanUserAgent({ engine: "chromium", headless: true, browserVersion: "149.0.0.0", platform });

      expect(forPlatform("linux")).toContain("(X11; Linux x86_64)");
      expect(forPlatform("win32")).toContain("(Windows NT 10.0; Win64; x64)");
    });

    it("corrects nothing when there is nothing to correct", () => {
      // Headful Chromium already sends an ordinary UA; other engines never send the headless token; an
      // unknown platform or an implausible version would make guessing worse than leaving it alone.
      expect(humanUserAgent({ engine: "chromium", headless: false, browserVersion: "149.0.0.0", platform: "darwin" }))
        .toBeUndefined();
      expect(humanUserAgent({ engine: "firefox", headless: true, browserVersion: "149.0.0.0", platform: "darwin" }))
        .toBeUndefined();
      expect(humanUserAgent({ engine: "chromium", headless: true, browserVersion: "149.0.0.0", platform: "sunos" }))
        .toBeUndefined();
      expect(humanUserAgent({ engine: "chromium", headless: true, browserVersion: "not-a-version", platform: "darwin" }))
        .toBeUndefined();
    });
  });

  describe("challenge detection", () => {
    it("recognizes the Cloudflare interstitial that replaced a dictionary page", () => {
      // Verbatim shape of the page captured on webvoyager-cambridge-dictionary-21 and -6, where the agent
      // reported "the live site is currently blocked by its Cloudflare security verification page".
      const notice = detectBrowserChallenge({
        url: "https://dictionary.cambridge.org/",
        title: "Just a moment...",
        text: "dictionary.cambridge.org\nPerforming security verification\n\nThis website is using a security service to protect itself.",
      });

      expect(notice).toMatchObject({
        protocol: OMEGA_BROWSER_CHALLENGE_NOTICE_PROTOCOL,
        status: "anti-bot-challenge",
        vendor: "cloudflare",
        // A managed check runs itself and navigates on — the one kind worth holding the navigation for.
        selfClearing: true,
      });
      expect(notice?.requiredStrategyChange).toMatch(/different route|deep link/i);
    });

    // The distinction that makes waiting affordable. Waiting out a CAPTCHA buys nothing and charges the full
    // settle budget to EVERY navigation to a walled origin — latency the agent pays instead of spending it on
    // another route.
    it("marks a challenge a human must solve as never self-clearing", () => {
      const terminal = [
        { title: "", text: "Our systems have detected unusual traffic from your computer network." },
        { title: "", text: "Please complete the reCAPTCHA to continue." },
        { title: "", text: "Please verify you are human." },
        { title: "Attention Required! | Cloudflare", text: "Sorry, you have been blocked." },
      ];
      for (const observation of terminal) {
        expect(detectBrowserChallenge(observation)).toMatchObject({ selfClearing: false });
      }
    });

    it("never treats a stated refusal as a check still in progress", () => {
      // A 403 alongside Cloudflare's holding copy is a DECISION, not a check running: do not wait it out.
      expect(detectBrowserChallenge({
        title: "Just a moment...",
        text: "Checking your browser before accessing the site.",
        httpStatus: 403,
      })).toMatchObject({ vendor: "cloudflare", selfClearing: false, httpStatus: 403 });
    });

    it("recognizes Google's unusual-traffic interstitial", () => {
      // webvoyager-google-search-7: "Google Search is currently blocked by a reCAPTCHA unusual traffic page".
      expect(detectBrowserChallenge({
        title: "https://www.google.com/search?q=test",
        text: "About this page\n\nOur systems have detected unusual traffic from your computer network.",
      })).toMatchObject({ vendor: "google" });
    });

    it("recognizes an unbranded human-verification page", () => {
      expect(detectBrowserChallenge({ title: "Security check", text: "Please verify you are human to continue." }))
        .toMatchObject({ vendor: "unknown" });
    });

    it("does not flag ordinary content, including an article that discusses CAPTCHAs", () => {
      // A false positive is worse than a miss: it would make the agent abandon a page it had actually loaded.
      expect(detectBrowserChallenge({
        title: "Cambridge Dictionary | English Dictionary",
        text: "behave well: to act in a way that people think is correct or polite.",
      })).toBeUndefined();

      // The word appears far into a real article body, outside the head a challenge document would occupy.
      expect(detectBrowserChallenge({
        title: "A history of web security",
        text: `${"Ordinary article prose. ".repeat(120)}Later the authors discuss reCAPTCHA adoption rates.`,
      })).toBeUndefined();
    });

    it("reports nothing for an empty observation", () => {
      expect(detectBrowserChallenge({})).toBeUndefined();
      expect(detectBrowserChallenge({ title: "", text: "   " })).toBeUndefined();
    });

    it("treats a refusal STATUS as decisive even when the body is deliberately bland", () => {
      // Measured: duckduckgo.com answers a declined client with `static-pages/418.html`, whose text is
      // "Unexpected error. Please try again." — indistinguishable from an outage by prose alone, so the
      // status is the only honest signal.
      const notice = detectBrowserChallenge({
        url: "https://duckduckgo.com/static-pages/418.html",
        title: "DuckDuckGo - Protection. Privacy. Peace of mind.",
        text: "Unexpected error. Please try again. If error persists, please email us.",
        httpStatus: 418,
      });

      expect(notice).toMatchObject({ status: "anti-bot-challenge", vendor: "unknown", httpStatus: 418 });
      expect(notice?.message).toContain("HTTP 418");
    });

    it("keeps a refusal distinct from a wrong request or a broken origin", () => {
      const ordinary = { title: "Not Found", text: "The page you requested does not exist." };
      // 404/400 mean the REQUEST was wrong; 500/502/503 mean the ORIGIN is broken. Neither is a bot wall, and
      // relabelling one would send the agent hunting for a different route to a page that simply is not there.
      for (const httpStatus of [400, 404, 410, 500, 502, 503]) {
        expect(detectBrowserChallenge({ ...ordinary, httpStatus })).toBeUndefined();
      }
      // Success statuses never flag on their own either.
      expect(detectBrowserChallenge({ title: "Report", text: "Revenue was 12.4 million.", httpStatus: 200 }))
        .toBeUndefined();
      for (const httpStatus of [401, 403, 418, 429]) {
        expect(detectBrowserChallenge({ ...ordinary, httpStatus })).toMatchObject({ httpStatus });
      }
    });

    it("keeps the vendor identification when a refusal status accompanies a recognizable challenge", () => {
      const notice = detectBrowserChallenge({
        title: "Just a moment...",
        text: "Performing security verification",
        httpStatus: 403,
      });

      expect(notice).toMatchObject({ vendor: "cloudflare", httpStatus: 403 });
    });
  });
});


describe("DX9-B06 vendor mentions are not challenge evidence", () => {
  it.each(["reCAPTCHA", "hCaptcha", "PerimeterX", "DataDome"])("leaves %s documentation readable", (vendor) => {
    for (const httpStatus of [200, undefined]) {
      expect(detectBrowserChallenge({
        title: `${vendor} integration guide`,
        text: "This article explains client configuration and server response formats.",
        ...(httpStatus !== undefined ? { httpStatus } : {}),
      })).toBeUndefined();
      expect(detectBrowserChallenge({
        title: "Web security integration guide",
        text: `${vendor} provides a web security service. This article explains configuration options.`,
        ...(httpStatus !== undefined ? { httpStatus } : {}),
      })).toBeUndefined();
    }
  });

  it.each([
    { title: "reCAPTCHA", text: "Please complete the reCAPTCHA to continue.", vendor: "recaptcha" },
    { title: "hCaptcha", text: "Please complete the hCaptcha to continue.", vendor: "hcaptcha" },
    { title: "PerimeterX", text: "Verify you are human to continue.", vendor: "perimeterx" },
    { title: "DataDome", text: "You have been blocked by the security service.", vendor: "datadome" },
  ])("retains explicit $vendor instructions as terminal challenges", ({ vendor, ...observation }) => {
    expect(detectBrowserChallenge({ ...observation, httpStatus: 200 })).toMatchObject({
      protocol: OMEGA_BROWSER_CHALLENGE_NOTICE_PROTOCOL,
      status: "anti-bot-challenge", vendor, selfClearing: false,
    });
  });
});
