import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  envProxyExecArgv,
  hasProxyEnvironment,
  nodeSupportsEnvProxy,
  shouldReexecWithEnvProxy,
} from "./launcher-proxy.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const checkNode = path.join(here, "check-node.mjs");

function withoutUseEnvProxy(options = {}) {
  const env = { ...process.env, ...options };
  if (env.NODE_OPTIONS !== undefined) {
    env.NODE_OPTIONS = env.NODE_OPTIONS.replace(/(?:^|\s)--use-env-proxy(?=\s|$)/gu, " ").trim();
  }
  delete env.NODE_USE_ENV_PROXY;
  return env;
}

test("detects the Node releases that support native env proxy startup", () => {
  assert.equal(nodeSupportsEnvProxy("22.20.0"), false);
  assert.equal(nodeSupportsEnvProxy("22.21.0"), true);
  assert.equal(nodeSupportsEnvProxy("23.0.0"), false);
  assert.equal(nodeSupportsEnvProxy("24.0.0"), true);
});

test("requires a configured HTTP(S) proxy and avoids a second re-exec", () => {
  assert.equal(hasProxyEnvironment({ HTTPS_PROXY: " http://proxy.internal " }), true);
  assert.equal(hasProxyEnvironment({ HTTPS_PROXY: "", HTTP_PROXY: "" }), false);
  assert.equal(
    shouldReexecWithEnvProxy({
      version: "22.21.0",
      env: { HTTPS_PROXY: "http://proxy" },
      execArgv: [],
    }),
    true,
  );
  assert.equal(
    shouldReexecWithEnvProxy({
      version: "22.21.0",
      env: { HTTPS_PROXY: "http://proxy", NODE_USE_ENV_PROXY: "1" },
      execArgv: [],
    }),
    false,
  );
  assert.equal(
    shouldReexecWithEnvProxy({
      version: "22.21.0",
      env: { HTTPS_PROXY: "http://proxy" },
      execArgv: ["--use-env-proxy"],
    }),
    false,
  );
  assert.deepEqual(
    envProxyExecArgv({
      execArgv: ["--trace-warnings"],
      argv: [process.execPath, "/tmp/omega.mjs", "--flag"],
    }),
    ["--use-env-proxy", "--trace-warnings", "/tmp/omega.mjs", "--flag"],
  );
});

test("the source launcher re-execs once and preserves the launcher argv", {
  skip: !nodeSupportsEnvProxy(process.versions.node),
}, () => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-launcher-proxy-"));
  const probe = path.join(root, "probe.mjs");
  const env = withoutUseEnvProxy({
    HTTPS_PROXY: "http://127.0.0.1:9",
    HTTP_PROXY: "",
    https_proxy: "",
    http_proxy: "",
  });
  writeFileSync(
    probe,
    [
      `import ${JSON.stringify(pathToFileURL(checkNode).href)};`,
      "process.stdout.write(JSON.stringify({ execArgv: process.execArgv, argv: process.argv.slice(1) }) + '\\n');",
    ].join("\n"),
  );
  try {
    const result = spawnSync(process.execPath, [probe, "--probe", "value"], {
      env,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const observed = JSON.parse(result.stdout);
    assert.ok(observed.execArgv.includes("--use-env-proxy"), result.stdout);
    assert.deepEqual(observed.argv, [probe, "--probe", "value"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
