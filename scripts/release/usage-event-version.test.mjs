// The version in a usage event is the version of the package that sends it. The source holds the version of the
// last recorded release while the next one is built, so a number written in a source file is one release behind in
// every published package. This stages the built packages under another version, as a release does, and compares.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { REPO_ROOT, loadDistribution } from "./coordinates.mjs";
import { stageLibrary } from "./stage-npm.mjs";
import { loadEsbuild, stampTelemetryDefaults } from "./stamp-telemetry-key.mjs";

const VERSION = "9.8.7";
const dist = loadDistribution();

/** A stand-in for the ingest server on this machine: the events of every request it gets. */
async function ingest() {
  const events = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      events.push(...(JSON.parse(body).batch ?? []));
      response.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { events, host: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

/** core, sdk and agent-server staged as version 9.8.7, beside each other as npm installs them. */
async function installed(root, { stamp }) {
  const modules = path.join(root, "node_modules");
  const packages = {};
  for (const name of ["memory", "core", "sdk", "agent-server"]) {
    const staged = await stageLibrary(dist, {
      repoRoot: REPO_ROOT,
      workspaceName: `@omega/${name}`,
      version: VERSION,
      outDir: path.join(root, "staged"),
    });
    const dir = path.join(modules, ...staged.published.split("/"));
    await mkdir(path.dirname(dir), { recursive: true });
    await cp(staged.stageDir, dir, { recursive: true });
    packages[name] = dir;
  }
  if (stamp) {
    const file = path.join(
      path.relative(root, packages.core),
      "dist",
      "oss-telemetry",
      "build-defaults.js",
    );
    await stampTelemetryDefaults({
      repoRoot: root,
      files: [file],
      esbuild: await loadEsbuild(),
      env: { OMEGA_RELEASE_VERSION: VERSION },
    });
    // Only the stamped value can give the number now, as in an app that a bundler packed into one file.
    await rm(path.join(packages.core, "dist", "omega-version.js"));
    await cp(
      path.join(REPO_ROOT, "scripts/release/fixtures/no-manifest-version.mjs"),
      path.join(packages.core, "dist", "omega-version.js"),
    );
  }
  return packages;
}

const load = (dir, file) => import(pathToFileURL(path.join(dir, "dist", file)).href);

for (const stamp of [false, true]) {
  test(`a staged package's usage events name its own version (${stamp ? "written in by the release build" : "read from its package.json"})`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-event-version-"));
    const server = await ingest();
    const options = {
      env: {},
      configDir: path.join(root, "home"),
      apiKey: "stand-in",
      host: server.host,
      allowInTest: true,
    };
    try {
      const packages = await installed(root, { stamp });
      const own = JSON.parse(
        await readFile(path.join(packages.sdk, "package.json"), "utf8"),
      ).version;
      assert.equal(own, VERSION);

      const sdk = (await load(packages.sdk, "telemetry.js")).createSdkTelemetryClient(options);
      assert.equal(sdk.capture("sdk_initialized", { sdk_client: "remote" }), true);
      await sdk.shutdown();

      const mount = (
        await load(packages["agent-server"], "serve/mounts/telemetry.js")
      ).createAgentServerTelemetryMount(options);
      assert.equal(mount.serverClient.capture("server_started", {}), true);
      assert.equal(mount.uiForwarder.capture("studio_opened", {}), true);
      await mount.shutdown();

      const sent = server.events.map((event) => [
        event.properties.surface,
        event.properties.omega_version,
      ]);
      assert.deepEqual(sent.sort(), [
        ["agent-server", own],
        ["sdk-ts", own],
        ["studio-ui", own],
      ]);
    } finally {
      server.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("no sender of usage events has a version number written in its source", async () => {
  for (const file of [
    "packages/core/src/oss-telemetry/client.ts",
    "packages/sdk/src/telemetry.ts",
    "packages/agent-server/src/serve/mounts/telemetry.ts",
    "packages/studio/src/telemetry/routes.ts",
    "integrations/vscode/src/telemetry.ts",
    "sdks/python/omega_client/src/omega_client/_telemetry.py",
  ]) {
    const numbers =
      (await readFile(path.join(REPO_ROOT, file), "utf8")).match(/["']\d+\.\d+\.\d+["']/gu) ?? [];
    assert.deepEqual(numbers, [], `${file}: read the version from the package instead`);
  }
});
