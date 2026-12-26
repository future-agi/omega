import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chromiumExecutableAvailable } from "./index.js";
import { playwrightChromiumInstalled } from "./playwright-chromium-installed.js";

const PROVIDER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const supported = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64", "win32-x64"].includes(
  `${process.platform}-${process.arch}`,
);

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), "omega-playwright-browsers-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true });
});

/** Runs `code` in a new Node with the package folder as its place, and returns what it printed. */
function inNode(code: string, browsers: string): string {
  const env = { ...process.env, PLAYWRIGHT_BROWSERS_PATH: browsers };
  const run = spawnSync(process.execPath, ["-e", code], { cwd: PROVIDER, env, encoding: "utf8" });
  expect(run.status, run.stderr).toBe(0);
  return run.stdout.trim();
}

/** Where the pinned Playwright itself looks for its Chromium. */
const askPlaywright = (): string =>
  inNode('console.log(require("playwright").chromium.executablePath())', folder);

function install(program: string): void {
  mkdirSync(path.dirname(program), { recursive: true });
  writeFileSync(program, "");
}

const look = (env: Record<string, string | undefined> = {}): boolean | undefined =>
  playwrightChromiumInstalled({ env: { PLAYWRIGHT_BROWSERS_PATH: folder, ...env } });

describe("whether Playwright's Chromium is installed, without loading Playwright", () => {
  it.runIf(supported)("finds the program exactly where the pinned Playwright looks for it", () => {
    const program = askPlaywright();
    expect(program.startsWith(folder)).toBe(true);
    expect(look()).toBe(false);
    install(program);
    expect(look()).toBe(true);
  });

  it.runIf(supported)("reads a chosen folder with .. in it as Playwright does", () => {
    const chosen = [folder, "missing", "..", "browsers"].join(path.sep);
    const code = 'console.log(require("playwright").chromium.executablePath())';
    const program = inNode(code, chosen);
    expect(program.startsWith(path.join(folder, "browsers"))).toBe(true);
    install(program);
    expect(look({ PLAYWRIGHT_BROWSERS_PATH: chosen })).toBe(true);
  });

  it("says no without the folder, and with other browsers in it", () => {
    expect(look({ PLAYWRIGHT_BROWSERS_PATH: path.join(folder, "missing") })).toBe(false);
    for (const name of ["firefox-1", "chromium_headless_shell-1255", "ffmpeg-1"])
      mkdirSync(path.join(folder, name));
    expect(look()).toBe(false);
  });

  it.runIf(supported)("says no when only another Playwright version left its Chromium", () => {
    mkdirSync(path.join(folder, "chromium-1"));
    expect(look()).toBe(false);
  });

  it.runIf(supported)("leaves to Playwright what the folder does not settle", () => {
    const program = askPlaywright();
    mkdirSync(path.join(folder, path.relative(folder, program).split(path.sep)[0] ?? ""));
    expect(look()).toBeUndefined();
    expect(look({ PLAYWRIGHT_BROWSERS_PATH: "0" })).toBeUndefined();
    expect(look({ PLAYWRIGHT_BROWSERS_PATH: "browsers" })).toBeUndefined();
    expect(look({ PLAYWRIGHT_HOST_PLATFORM_OVERRIDE: "ubuntu24.04-x64" })).toBeUndefined();
    const file = path.join(folder, "file");
    writeFileSync(file, "");
    expect(look({ PLAYWRIGHT_BROWSERS_PATH: file })).toBeUndefined();
  });

  it("uses the default folder of each system", () => {
    const home = folder;
    const at = (platform: string, ...cache: string[]): void => {
      const env = { XDG_CACHE_HOME: undefined, LOCALAPPDATA: undefined };
      expect(playwrightChromiumInstalled({ env, home, platform, arch: "x64" })).toBe(false);
      mkdirSync(path.join(home, ...cache, "ms-playwright", "chromium-1"), { recursive: true });
      const browsersJson = (): undefined => undefined;
      expect(
        playwrightChromiumInstalled({ env, home, platform, arch: "x64", browsersJson }),
      ).toBeUndefined();
    };
    at("linux", ".cache");
    at("darwin", "Library", "Caches");
    at("win32", "AppData", "Local");
  });

  it("the question of every chat start does not load Playwright", () => {
    const loaded = (): string[] =>
      Object.keys(createRequire(import.meta.url).cache).filter((file) =>
        file.includes(`${path.sep}playwright-core${path.sep}`),
      );
    vi.stubEnv("PLAYWRIGHT_BROWSERS_PATH", folder);
    expect(typeof chromiumExecutableAvailable()).toBe("boolean");
    expect(loaded()).toEqual([]);
  });
});
