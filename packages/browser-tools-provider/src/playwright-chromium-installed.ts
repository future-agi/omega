/**
 * Whether Playwright's own Chromium is installed, read from its folder. Every chat start asks this to decide if it
 * offers the browser tools, and loading Playwright only for the answer takes about a quarter of a second.
 *
 * The folder rules are those of the pinned Playwright (`registryDirectory`, `readDescriptors` and `EXECUTABLE_PATHS` in
 * playwright-core). Whatever they do not settle is `undefined`: then Playwright itself has to be asked.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";

export interface PlaywrightChromiumOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: string;
  readonly arch?: string;
  readonly home?: string;
  /** Playwright's list of browser revisions, as text; undefined when it cannot be read. */
  readonly browsersJson?: () => string | undefined;
}

/** The program inside a `chromium-<revision>` folder, by `platform-arch`. */
const PROGRAM: Readonly<Record<string, readonly string[]>> = {
  "linux-x64": ["chrome-linux64", "chrome"],
  "linux-arm64": ["chrome-linux-arm64", "chrome"],
  "darwin-x64": macProgram("chrome-mac-x64"),
  "darwin-arm64": macProgram("chrome-mac-arm64"),
  "win32-x64": ["chrome-win64", "chrome.exe"],
};

function macProgram(folder: string): readonly string[] {
  const app = "Google Chrome for Testing";
  return [folder, `${app}.app`, "Contents", "MacOS", app];
}

/** A setting as Playwright reads it: from the environment, or from npm's configuration in it. */
function setting(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  return env[name] ?? env[`npm_config_${lower}`] ?? env[`npm_package_config_${lower}`];
}

function browsersFolder(options: PlaywrightChromiumOptions): string | undefined {
  const env = options.env ?? process.env;
  const chosen = setting(env, "PLAYWRIGHT_BROWSERS_PATH");
  // "0" is a folder inside the package, and a relative one depends on where npm was started.
  // Playwright joins paths, which takes ".." out of the text before the disk is asked.
  if (chosen) return path.isAbsolute(chosen) ? path.normalize(chosen) : undefined;
  const home = options.home ?? homedir();
  const platform = options.platform ?? process.platform;
  const cache =
    platform === "linux"
      ? env["XDG_CACHE_HOME"] || path.join(home, ".cache")
      : platform === "darwin"
        ? path.join(home, "Library", "Caches")
        : platform === "win32"
          ? env["LOCALAPPDATA"] || path.join(home, "AppData", "Local")
          : undefined;
  return cache !== undefined && path.isAbsolute(cache)
    ? path.join(cache, "ms-playwright")
    : undefined;
}

/** The folders of the installed Playwright and its core, where npm and pnpm put them; never resolved as a package. */
export function installedPlaywrightFolders():
  | readonly [playwright: string, core: string]
  | undefined {
  const folder = path.dirname(createRequire(import.meta.url).resolve("playwright"));
  const core = [
    path.join(folder, "node_modules", "playwright-core"),
    path.join(folder, "..", "playwright-core"),
  ].find((place) => existsSync(path.join(place, "browsers.json")));
  return core === undefined ? undefined : [folder, core];
}

function installedBrowsersJson(): string | undefined {
  const folders = installedPlaywrightFolders();
  return folders && readFileSync(path.join(folders[1], "browsers.json"), "utf8");
}

function chromiumRevision(json: string | undefined): string | undefined {
  if (json === undefined) return undefined;
  const list = JSON.parse(json) as {
    browsers?: { name?: unknown; revision?: unknown; revisionOverrides?: unknown }[];
  };
  const entry = list.browsers?.find((browser) => browser.name === "chromium");
  // A system with a revision of its own: Playwright knows which one this is.
  if (entry === undefined || entry.revisionOverrides !== undefined) return undefined;
  return typeof entry.revision === "string" ? entry.revision : undefined;
}

/** True or false when the folder settles it, `undefined` when only Playwright can say. Never throws. */
export function playwrightChromiumInstalled(
  options: PlaywrightChromiumOptions = {},
): boolean | undefined {
  const program = playwrightChromiumProgram(options);
  return typeof program === "string" ? true : program;
}

/** The installed program itself, `false` when there is none, `undefined` when only Playwright can say. Never throws. */
export function playwrightChromiumProgram(
  options: PlaywrightChromiumOptions = {},
): string | false | undefined {
  try {
    const env = options.env ?? process.env;
    if (setting(env, "PLAYWRIGHT_HOST_PLATFORM_OVERRIDE")) return undefined;
    const folder = browsersFolder(options);
    if (folder === undefined) return undefined;
    let names: string[];
    try {
      names = readdirSync(folder);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? false : undefined;
    }
    // `chromium-<revision>`, or `chromium_<system>_special-<revision>`; the headless shell is another program.
    if (!names.some((name) => /^chromium(?:_.*_special)?-/.test(name))) return false;
    const revision = chromiumRevision((options.browsersJson ?? installedBrowsersJson)());
    const system = `${options.platform ?? process.platform}-${options.arch ?? process.arch}`;
    const program = Object.hasOwn(PROGRAM, system) ? PROGRAM[system] : undefined;
    if (revision === undefined || program === undefined) return undefined;
    const own = path.join(folder, `chromium-${revision}`);
    // Only browsers of other Playwright versions: the pinned one starts none of them.
    if (!existsSync(own)) return false;
    const file = path.join(own, ...program);
    return existsSync(file) ? file : undefined;
  } catch {
    return undefined;
  }
}
