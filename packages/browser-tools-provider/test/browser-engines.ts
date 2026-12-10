// Which Playwright engines a live browser test runs on. An engine that is not installed is skipped, except under
// OMEGA_BROWSER_ENGINES_REQUIRED=1 (the CI browser-engines job), where the test runs and fails at launch instead,
// so a missing browser can never pass as a skip.
import { existsSync } from "node:fs";

import { chromium, firefox, webkit } from "playwright";

export const BROWSER_ENGINES = ["chromium", "firefox", "webkit"] as const;
export type BrowserEngineName = (typeof BROWSER_ENGINES)[number];

/**
 * The engines that can hold allowedOrigins. WebKit cannot (its WebRTC sends UDP no proxy carries, and it has no
 * setting against that), so a WebKit launch with allowedOrigins throws; origin-policy-webrtc-live.test.ts proves both.
 */
export const ALLOWED_ORIGIN_ENGINES = ["chromium", "firefox"] as const;

const TYPES = { chromium, firefox, webkit } as const;

export const BROWSER_ENGINES_REQUIRED = process.env.OMEGA_BROWSER_ENGINES_REQUIRED === "1";

export function browserEngineInstalled(engine: BrowserEngineName): boolean {
  try {
    const executable = TYPES[engine].executablePath();
    return typeof executable === "string" && executable.length > 0 && existsSync(executable);
  } catch {
    return false;
  }
}

/** True when a live test on `engine` runs: the engine is installed, or every engine is required. */
export function runsOnBrowserEngine(engine: BrowserEngineName): boolean {
  return BROWSER_ENGINES_REQUIRED || browserEngineInstalled(engine);
}
