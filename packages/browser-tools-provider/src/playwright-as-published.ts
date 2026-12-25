import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { installedPlaywrightFolders } from "./playwright-chromium-installed.js";

/**
 * The files the pinned Playwright reads when it is loaded, and the SHA-256 of all of them one after another. When
 * Playwright is updated, playwright-as-published.test.ts fails and prints the new list and sum.
 */
export const PLAYWRIGHT_FILES = {
  version: "1.65.1",
  playwright: ["index.js", "package.json"],
  core: [
    "index.js",
    "package.json",
    "browsers.json",
    "lib/bootstrap.js",
    "lib/coreBundle.js",
    "lib/utilsBundle.js",
  ],
  sha256: "86b9de54975888eaff586de4fe03a05c1c1d64a385d48d70fc63188ba2f75f35",
} as const;

/** The sum of the files as they are in these folders. Throws when one cannot be read. */
export function playwrightFilesSum(playwright: string, core: string): string {
  const sum = createHash("sha256");
  for (const file of PLAYWRIGHT_FILES.playwright)
    sum.update(readFileSync(path.join(playwright, file)));
  for (const file of PLAYWRIGHT_FILES.core) sum.update(readFileSync(path.join(core, file)));
  return sum.digest("hex");
}

/**
 * The version of the installed Playwright when every file it loads is as published. It loads then, which this finds out
 * in a few milliseconds and loading it in about a quarter of a second. `undefined` in every other case: another version,
 * a damaged one, none at all. Then only loading it tells. Never throws.
 */
export function playwrightAsPublished(): string | undefined {
  try {
    const folders = installedPlaywrightFolders();
    if (folders === undefined || playwrightFilesSum(...folders) !== PLAYWRIGHT_FILES.sha256)
      return undefined;
    return PLAYWRIGHT_FILES.version;
  } catch {
    return undefined;
  }
}
