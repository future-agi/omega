import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import {
  COMPILED_FILES,
  loadEsbuild,
  stampTelemetryDefaults,
  telemetryDefines,
} from "./stamp-telemetry-key.mjs";

// The shape tsc emits for packages/core/src/oss-telemetry/build-defaults.ts.
const CORE_COMPILED = [
  'export const BUILD_POSTHOG_KEY = typeof __OMEGA_BUILD_POSTHOG_KEY__ === "string" ? __OMEGA_BUILD_POSTHOG_KEY__.trim() : "";',
  'export const BUILD_POSTHOG_HOST = typeof __OMEGA_BUILD_POSTHOG_HOST__ === "string" ? __OMEGA_BUILD_POSTHOG_HOST__.trim() : "";',
  'export const BUILD_OMEGA_VERSION = typeof __OMEGA_BUILD_VERSION__ === "string" ? __OMEGA_BUILD_VERSION__.trim() : "";',
  "",
].join("\n");

// The shape tsc emits for the two constants in packages/cli/src/telemetry/config.ts.
const CLI_COMPILED = [
  'export const DEFAULT_POSTHOG_HOST = typeof __OMEGA_BUILD_POSTHOG_HOST__ === "string" && __OMEGA_BUILD_POSTHOG_HOST__.trim().length > 0',
  '    ? __OMEGA_BUILD_POSTHOG_HOST__.trim().replace(/\\/+$/u, "")',
  '    : "https://us.i.posthog.com";',
  'export const DEFAULT_POSTHOG_API_KEY = typeof __OMEGA_BUILD_POSTHOG_KEY__ === "string" ? __OMEGA_BUILD_POSTHOG_KEY__.trim() : "";',
  "",
].join("\n");

const [CORE_FILE, CLI_FILE] = COMPILED_FILES;

async function stampWith(env) {
  const root = await mkdtemp(path.join(tmpdir(), "omega-stamp-"));
  try {
    for (const [relative, source] of [
      [CORE_FILE, CORE_COMPILED],
      [CLI_FILE, CLI_COMPILED],
    ]) {
      const file = path.join(root, relative);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, source);
    }
    const result = await stampTelemetryDefaults({
      repoRoot: root,
      env,
      esbuild: await loadEsbuild(),
    });
    const load = async (relative) => {
      const file = path.join(root, relative);
      return {
        code: await readFile(file, "utf8"),
        module: await import(`${pathToFileURL(file).href}?t=${Date.now()}`),
      };
    };
    return { result, core: await load(CORE_FILE), cli: await load(CLI_FILE) };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("the stamp bakes the release key and host into the compiled defaults", async () => {
  const { result, core, cli } = await stampWith({
    OMEGA_POSTHOG_KEY: " dummy-release-key ",
    OMEGA_POSTHOG_HOST: "https://ingest.example.test",
    OMEGA_RELEASE_VERSION: "9.8.7",
  });
  assert.equal(result.keyBaked, true);
  assert.equal(core.module.BUILD_POSTHOG_KEY, "dummy-release-key");
  assert.equal(core.module.BUILD_POSTHOG_HOST, "https://ingest.example.test");
  assert.equal(core.module.BUILD_OMEGA_VERSION, "9.8.7");
  assert.equal(cli.module.DEFAULT_POSTHOG_API_KEY, "dummy-release-key");
  assert.equal(cli.module.DEFAULT_POSTHOG_HOST, "https://ingest.example.test");
  for (const { code } of [core, cli]) assert.doesNotMatch(code, /__OMEGA_BUILD_/);
});

test("without a key the stamp bakes in empty strings, which keeps telemetry a no-op", async () => {
  const { result, core, cli } = await stampWith({});
  assert.equal(result.keyBaked, false);
  assert.equal(core.module.BUILD_POSTHOG_KEY, "");
  assert.equal(core.module.BUILD_POSTHOG_HOST, "");
  assert.equal(core.module.BUILD_OMEGA_VERSION, "");
  assert.equal(cli.module.DEFAULT_POSTHOG_API_KEY, "");
  assert.equal(cli.module.DEFAULT_POSTHOG_HOST, "https://us.i.posthog.com");
});

test("the define map matches the identifiers the CLI bundle defines", async () => {
  assert.deepEqual(Object.keys(telemetryDefines({})), [
    "__OMEGA_BUILD_POSTHOG_KEY__",
    "__OMEGA_BUILD_POSTHOG_HOST__",
    "__OMEGA_BUILD_VERSION__",
  ]);
  const bundle = await readFile(
    new URL("../../packages/cli/scripts/bundle.mjs", import.meta.url),
    "utf8",
  );
  for (const name of Object.keys(telemetryDefines({})))
    assert.ok(bundle.includes(name), `bundle.mjs defines ${name}`);
});

test("every stamped module compiles from a source that reads the build-time identifiers it needs", async () => {
  for (const relative of COMPILED_FILES) {
    const source = relative
      .replace(`${path.sep}dist${path.sep}`, `${path.sep}src${path.sep}`)
      .replace(/\.js$/u, ".ts");
    const text = await readFile(
      new URL(`../../${source.split(path.sep).join("/")}`, import.meta.url),
      "utf8",
    );
    // The CLI reads its version from the package.json beside it, which a release writes.
    const needed = Object.keys(telemetryDefines({})).filter(
      (name) => relative === CORE_FILE || name !== "__OMEGA_BUILD_VERSION__",
    );
    for (const name of needed) assert.ok(text.includes(name), `${source} reads ${name}`);
  }
});

// The three Node images build the CLI with tsc and run that output, so each must stamp it in its build stage.
test("the omega-cli, omega-server and omega-studio images stamp the compiled telemetry modules", async () => {
  for (const dockerfile of [
    "Dockerfile",
    "docker/agent-server.Dockerfile",
    "docker/studio.Dockerfile",
  ]) {
    const text = await readFile(new URL(`../../${dockerfile}`, import.meta.url), "utf8");
    const runtime = text.indexOf("AS runtime");
    const build = text.indexOf('pnpm --filter "@omega/cli..." build');
    const stamp = text.indexOf("RUN node scripts/release/stamp-telemetry-key.mjs");
    assert.ok(
      build > 0 && stamp > build && stamp < runtime,
      `${dockerfile} stamps after the build, in the build stage`,
    );
    for (const name of ["OMEGA_POSTHOG_KEY", "OMEGA_POSTHOG_HOST"]) {
      assert.ok(
        text.slice(build, stamp).includes(`ARG ${name}`),
        `${dockerfile} declares ARG ${name} before the stamp`,
      );
      assert.ok(
        !text.slice(runtime).includes(name),
        `${dockerfile} keeps ${name} out of the runtime stage`,
      );
    }
  }
});

test("the stamp refuses when a package is not built", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "omega-stamp-missing-"));
  try {
    await assert.rejects(
      stampTelemetryDefaults({ repoRoot: root, env: {}, esbuild: await loadEsbuild() }),
      /is not built/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
