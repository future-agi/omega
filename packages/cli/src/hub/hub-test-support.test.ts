/**
 * The hub tests' captured io isolates Omega's own config and cache (NO_XDG) without hiding anything
 * an entry needs from the machine: Playwright reads XDG_CACHE_HOME on Linux, so an io that moved it
 * sent browser entries (local-web-gui, shop-browser-assistant in hub check) to an empty NO_XDG cache.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { NO_XDG, REPO_ROOT, captureIo, playwrightBrowsersPath } from "./hub-test-support.js";

/** The `playwright` the browser tools load, resolved from their package. */
const PLAYWRIGHT = createRequire(path.join(REPO_ROOT, "packages", "browser-tools-provider", "package.json")).resolve("playwright");

/** Each child loads Playwright, which takes seconds on a loaded machine. */
const SPAWN_TIMEOUT = 60_000;

/** Where Playwright looks for Chromium in a child started with `env`, as an entry would be. */
function chromiumIn(env: NodeJS.ProcessEnv): string {
  const code = "process.stdout.write(require(process.argv[1]).chromium.executablePath())";
  return execFileSync(process.execPath, ["-e", code, PLAYWRIGHT], { env, cwd: os.tmpdir(), encoding: "utf8" });
}

describe("captureIo", () => {
  it("keeps Omega's config and cache under NO_XDG, and an entry's Playwright finds the browsers this machine has", () => {
    const env = captureIo().io.env ?? {};
    expect(env.XDG_CONFIG_HOME).toBe(path.join(NO_XDG, "config"));
    expect(env.XDG_CACHE_HOME).toBe(path.join(NO_XDG, "cache"));
    const real = chromiumIn(process.env);
    const captured = chromiumIn(env);
    expect(captured).toBe(real);
    expect(captured.startsWith(NO_XDG)).toBe(false);
  }, SPAWN_TIMEOUT);

  it("lets a test name its own Playwright browsers", () => {
    const env = captureIo({ env: { PLAYWRIGHT_BROWSERS_PATH: "/somewhere/else" } }).io.env ?? {};
    expect(env.PLAYWRIGHT_BROWSERS_PATH).toBe("/somewhere/else");
  });
});

describe("playwrightBrowsersPath", () => {
  const home = "/home/u";
  it("follows Playwright's rule: the variable first, then the platform cache (XDG_CACHE_HOME on Linux only)", () => {
    expect(playwrightBrowsersPath({ XDG_CACHE_HOME: "/x" }, "linux", home)).toBe(path.join("/x", "ms-playwright"));
    expect(playwrightBrowsersPath({}, "linux", home)).toBe(path.join(home, ".cache", "ms-playwright"));
    expect(playwrightBrowsersPath({ XDG_CACHE_HOME: "/x" }, "darwin", home)).toBe(path.join(home, "Library", "Caches", "ms-playwright"));
    expect(playwrightBrowsersPath({ LOCALAPPDATA: "/l" }, "win32", home)).toBe(path.join("/l", "ms-playwright"));
    expect(playwrightBrowsersPath({}, "win32", home)).toBe(path.join(home, "AppData", "Local", "ms-playwright"));
    expect(playwrightBrowsersPath({ PLAYWRIGHT_BROWSERS_PATH: "/b", XDG_CACHE_HOME: "/x" }, "linux", home)).toBe("/b");
    expect(playwrightBrowsersPath({ PLAYWRIGHT_BROWSERS_PATH: "0" }, "linux", home)).toBe("0");
    expect(playwrightBrowsersPath({ PLAYWRIGHT_BROWSERS_PATH: "rel", INIT_CWD: "/i" }, "linux", home, "/c")).toBe(path.join("/i", "rel"));
    expect(playwrightBrowsersPath({ PLAYWRIGHT_BROWSERS_PATH: "rel" }, "linux", home, "/c")).toBe(path.join("/c", "rel"));
  });

  it("agrees with the Playwright installed here", () => {
    const where = playwrightBrowsersPath();
    if (where === "0") return;
    expect(chromiumIn(process.env).startsWith(where + path.sep)).toBe(true);
  }, SPAWN_TIMEOUT);
});
