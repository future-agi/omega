// Shared helpers for the README screenshot scripts in this directory.
//
// Playwright comes from the workspace (packages/browser-tools-provider depends on it), so these
// scripts need a built checkout and nothing else installed. The browser is the first of:
//   1. OMEGA_SHOTS_CHROME, a path to any Chromium or chrome-headless-shell binary;
//   2. the newest chromium_headless_shell-* in Playwright's browser cache
//      (PLAYWRIGHT_BROWSERS_PATH, else the per-OS default cache directory);
//   3. the binary this Playwright version expects (`npx playwright install chromium-headless-shell`).

import { spawn } from "node:child_process";
import { existsSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

export const REPO = path.resolve(import.meta.dirname, "../../../..");
export const ASSETS = path.resolve(import.meta.dirname, "..");
export const VIEWPORT = { width: 1280, height: 800 };

const require = createRequire(path.join(REPO, "packages/browser-tools-provider/package.json"));

function playwrightCache() {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) return process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Caches", "ms-playwright");
  if (process.platform === "win32") return path.join(os.homedir(), "AppData", "Local", "ms-playwright");
  return path.join(os.homedir(), ".cache", "ms-playwright");
}

function findBinary(dir, names, depth = 0) {
  if (depth > 3 || !existsSync(dir)) return null;
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (names.includes(entry) && statSync(full).isFile()) return full;
  }
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      const found = findBinary(full, names, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function revision(name) {
  return Number(name.split("-").at(-1)) || 0;
}

export function browserExecutable(chromium) {
  if (process.env.OMEGA_SHOTS_CHROME) return process.env.OMEGA_SHOTS_CHROME;
  const cache = playwrightCache();
  if (existsSync(cache)) {
    const shells = readdirSync(cache)
      .filter((name) => name.startsWith("chromium_headless_shell-"))
      .sort((a, b) => revision(b) - revision(a));
    for (const shell of shells) {
      const found = findBinary(path.join(cache, shell), ["chrome-headless-shell", "chrome-headless-shell.exe"]);
      if (found) return found;
    }
  }
  const expected = chromium.executablePath();
  if (existsSync(expected)) return expected;
  throw new Error(
    "No Chromium found. Set OMEGA_SHOTS_CHROME, or run `npx playwright install chromium-headless-shell`."
  );
}

export async function launchBrowser() {
  const { chromium } = require("playwright");
  return chromium.launch({ executablePath: browserExecutable(chromium) });
}

/** A page that records uncaught errors and console errors, so a capture can refuse a broken page. */
export async function newPage(browser, { colorScheme = "light" } = {}) {
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1, colorScheme });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  return { context, page, errors };
}

/** Fail when the page logged errors or scrolls sideways. */
export async function assertCleanPage(page, errors, label) {
  if (errors.length > 0) throw new Error(`${label}: page errors: ${errors.join(" | ")}`);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  if (overflow > 0) throw new Error(`${label}: page scrolls sideways by ${overflow}px`);
}

/**
 * Losslessly recompress a PNG in place with ImageMagick when it is on PATH (strip metadata, maximum
 * zlib level, adaptive filtering), keeping whichever file is smaller. It trims the dark console
 * shots by about a tenth; Chromium's own output is already smaller for the docs shots.
 */
export async function optimizePng(file) {
  const tmp = `${file}.tmp.png`;
  const ok = await run("magick", [file, "-strip", "-define", "png:compression-level=9", "-define", "png:compression-filter=5", tmp], { quiet: true });
  if (!ok) return;
  if (statSync(tmp).size < statSync(file).size) renameSync(tmp, file);
  else rmSync(tmp);
}

/** Run a command to completion; resolves true on exit 0, false otherwise (or when it is missing). */
export function run(command, args, { cwd = REPO, env = process.env, quiet = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: quiet ? "ignore" : "inherit" });
    child.on("error", () => resolve(false));
    child.on("exit", (code) => resolve(code === 0));
  });
}

/** The environment for a child process that must not reach a paid model or a cloud credential. */
export function offlineEnv(extra = {}) {
  const env = { ...process.env, NODE_NO_WARNINGS: "1", ...extra };
  for (const key of Object.keys(env)) {
    if (/(_API_KEY|_API_TOKEN|_ACCESS_TOKEN)$/.test(key)) delete env[key];
  }
  for (const key of [
    "GOOGLE_APPLICATION_CREDENTIALS",
    "OMEGA_VERTEX_SA",
    "OMEGA_VERTEX_CREDS",
    "OMEGA_LIVE_VERTEX",
    "OMEGA_CHAT_LIVE",
    "OMEGA_MODEL_BASE_URL",
    "OMEGA_MODEL",
    "OMEGA_CODE_WORKER_MIND_DIR"
  ]) {
    delete env[key];
  }
  return env;
}
