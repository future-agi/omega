import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { browserToolsReadiness } from "./index.js";
import {
  PLAYWRIGHT_FILES,
  playwrightAsPublished,
  playwrightFilesSum,
} from "./playwright-as-published.js";
import { installedPlaywrightFolders } from "./playwright-chromium-installed.js";

const PROVIDER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const [PLAYWRIGHT, CORE] = installedPlaywrightFolders() ?? ["", ""];

/** Runs `code` in a new Node with the package folder as its place, and returns what it printed. */
function inNode(code: string): string {
  const run = spawnSync(process.execPath, ["-e", code], { cwd: PROVIDER, encoding: "utf8" });
  expect(run.status, run.stderr).toBe(0);
  return run.stdout.trim();
}

let folder: string;
beforeEach(() => {
  folder = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-playwright-files-")));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true });
});

describe("Playwright as published", () => {
  it("names every file the pinned Playwright reads when it is loaded, with their sum", () => {
    const read = inNode(`
      const fs = require("node:fs"), before = fs.readFileSync, seen = new Set(["${path.join(PLAYWRIGHT, "package.json").replaceAll("\\", "/")}"]);
      fs.readFileSync = function (file, ...rest) { if (/node_modules/.test(String(file))) seen.add(file); return before.call(this, file, ...rest); };
      require("playwright").chromium.executablePath();
      for (const file of Object.keys(require.cache)) seen.add(file);
      console.log(JSON.stringify([...seen]));`);
    const files = new Set((JSON.parse(read) as string[]).map((file) => path.resolve(file)));
    const named = [
      ...PLAYWRIGHT_FILES.playwright.map((file) => path.join(PLAYWRIGHT, file)),
      ...PLAYWRIGHT_FILES.core.map((file) => path.join(CORE, file)),
    ].map((file) => realpathSync(file));
    expect([...files].sort()).toEqual(named.sort());
    expect(playwrightFilesSum(PLAYWRIGHT, CORE)).toBe(PLAYWRIGHT_FILES.sha256);
    const manifest = createRequire(import.meta.url)("playwright/package.json") as {
      version: string;
    };
    expect(manifest.version).toBe(PLAYWRIGHT_FILES.version);
    expect(playwrightAsPublished()).toBe(PLAYWRIGHT_FILES.version);
  });

  it("has another sum when one byte of any of the files is changed, and none when one is missing", () => {
    const [playwright, core] = [
      path.join(folder, "playwright"),
      path.join(folder, "playwright-core"),
    ];
    const copy = (): void => {
      for (const file of PLAYWRIGHT_FILES.playwright)
        cpSync(path.join(PLAYWRIGHT, file), path.join(playwright, file));
      for (const file of PLAYWRIGHT_FILES.core)
        cpSync(path.join(CORE, file), path.join(core, file));
    };
    mkdirSync(path.join(core, "lib"), { recursive: true });
    copy();
    expect(playwrightFilesSum(playwright, core)).toBe(PLAYWRIGHT_FILES.sha256);
    for (const file of [
      ...PLAYWRIGHT_FILES.playwright.map((name) => path.join(playwright, name)),
      ...PLAYWRIGHT_FILES.core.map((name) => path.join(core, name)),
    ]) {
      writeFileSync(file, " ", { flag: "a" });
      expect(playwrightFilesSum(playwright, core)).not.toBe(PLAYWRIGHT_FILES.sha256);
      rmSync(file);
      expect(() => playwrightFilesSum(playwright, core)).toThrow();
      copy();
    }
  });

  it("gives the doctor the answer Playwright gives, without and with its Chromium", () => {
    vi.stubEnv("PLAYWRIGHT_BROWSERS_PATH", folder);
    const without = browserToolsReadiness();
    expect(without.chromiumExecutable).toBeUndefined();
    const program = inNode('console.log(require("playwright").chromium.executablePath())');
    mkdirSync(path.dirname(program), { recursive: true });
    writeFileSync(program, "");
    expect(browserToolsReadiness()).toEqual({ ...without, chromiumExecutable: program });
  });
});
