// Run the documented setup commands, not a mock of pnpm or Playwright. CI first builds the
// workspace and provisions Chromium (including ffmpeg/headless-shell); this replay is offline.
// Keep this .mjs test outside docs:snippets' parallel *.test.ts pool: it rebuilds core serially.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import "../../../scripts/lib/no-sign-in-preload.mjs";
import { installNetworkGuard } from "../../../packages/core/dist/testing/network-guard.js";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const MARKER = "<!-- verified-by: examples/docs/_shared/setup-commands.test.mjs -->";
const CHILD = "OMEGA_DOCS_SETUP_COMMAND_CHILD";
installNetworkGuard();
// A refused connection must fail before DNS/network I/O, including in every pnpm/tsc child.
const socket = new net.Socket();
try {
  assert.throws(() => socket.connect({ host: "docs-setup.invalid", port: 443 }), { name: "NetworkBlockedError" });
} finally {
  socket.destroy();
}

function fence(file) {
  const text = readFileSync(path.join(ROOT, file), "utf8");
  const parts = text.split(MARKER);
  assert.equal(parts.length, 2, `${file}: exactly one setup-command marker`);
  const match = /^\s*```[^\n]*\n([\s\S]*?)\n```/.exec(parts[1]);
  assert.ok(match, `${file}: marker must immediately precede a fence`);
  return match[1];
}

function commands(file) {
  return fence(file).split("\n").map((line) => line.split(/\s+#/)[0].trim())
    .filter(Boolean).map((line) => line.split(/\s+/));
}

function childEnv() {
  // Do not forward provider keys, proxy settings, live-test allowlists or download-skip toggles.
  const env = {};
  for (const key of ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "SystemRoot", "ComSpec", "PATHEXT",
    "XDG_CACHE_HOME", "PLAYWRIGHT_BROWSERS_PATH", "PNPM_HOME", "CI"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  env[CHILD] = "1";
  env.npm_config_offline = "true";
  env.COREPACK_ENABLE_NETWORK = "0";
  env.COREPACK_ENABLE_DOWNLOAD_PROMPT = "0";
  env.PLAYWRIGHT_SKIP_BROWSER_GC = "1";
  // Reuse this module as a preload, but do not register its tests in command children.
  // Preserve the caller's resource limits and the sign-in guard installed above.
  env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} --import=${import.meta.url}`.trim();
  return env;
}

function run(argv, cwd = ROOT) {
  const result = spawnSync(argv[0], argv.slice(1), {
    cwd, env: childEnv(), encoding: "utf8", timeout: 600_000, maxBuffer: 8 * 1024 * 1024
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, `${argv.join(" ")}: interrupted`);
  assert.equal(result.status, 0, `${argv.join(" ")}\n${result.stdout}\n${result.stderr}`);
  return result;
}

if (process.env[CHILD] !== "1") {
  test("the memory setup builds core and runs a saved example with the documented commands", () => {
    const file = "docs/memory/03-using-it.md";
    const actual = commands(file);
    assert.deepEqual(actual, [
      ["pnpm", "--filter", "./packages/core", "run", "build"],
      ["node", "your-example.mjs"]
    ]);
    run(actual[0]);
    assert.ok(existsSync(path.join(ROOT, "packages/core/dist/index.js")), "core build output exists");
    // The placeholder is the reader's filename: save the page's actual first-write/read example.
    const section = readFileSync(path.join(ROOT, file), "utf8").split("## 3.2 A first write and read\n")[1];
    assert.ok(section, "the documented first-write/read example exists");
    const sample = /```js\n([\s\S]*?)\n```/.exec(section)?.[1];
    assert.ok(sample, "the example has a JavaScript fence");
    const scratch = path.join(ROOT, ".omega");
    mkdirSync(scratch, { recursive: true });
    const dir = mkdtempSync(path.join(scratch, "docs-setup-"));
    try {
      writeFileSync(path.join(dir, "your-example.mjs"), `${sample}\nif (hits.length !== 1) throw new Error("expected one memory hit");\n`, { flag: "wx" });
      run(actual[1], dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("both browser pages' exact Chromium install command succeeds with the provisioned cache offline", () => {
    const expected = [["pnpm", "--filter", "./packages/browser-tools-provider", "exec", "playwright", "install", "chromium"]];
    const first = commands("docs/public-docs/integrations/tools/browser.md");
    const second = commands("docs/public-docs/tutorials/browse-the-web.md");
    assert.deepEqual(first, expected);
    assert.deepEqual(second, expected);
    const require = createRequire(path.join(ROOT, "packages/browser-tools-provider/package.json"));
    const { chromium } = require("playwright");
    assert.ok(existsSync(chromium.executablePath()), "provision Chromium before this offline replay; never skip");
    run(first[0]);
    run(second[0]);
    assert.ok(existsSync(chromium.executablePath()), "the real Chromium executable is still installed");
  });
}
