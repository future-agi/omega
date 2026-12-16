#!/usr/bin/env node
// The workspace package tests, split into the shards of ci.yml's workspace-tests job, and the quarantined test files.
//   node scripts/workspace-tests.mjs --shard <name>   runs each package of one shard the way the root `pnpm test` does
//   node scripts/workspace-tests.mjs --quarantined    runs only the quarantined files (pnpm test:quarantined)
//   node scripts/workspace-tests.mjs --list           prints each shard and its packages
// Each package runs whether or not an earlier one failed; the summary lists every result and the exit code is 1 if any failed.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { QUARANTINE_ENV, readQuarantine } from "./lib/test-quarantine.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Each shard is one CI job: a full install and build, then its packages' tests one after the other. The large suites
// get a shard each; the small ones share.
export const SHARDS = {
  core: ["core"],
  cli: ["cli"],
  memory: ["memory"],
  "agent-harness": ["agent-harness"],
  browser: ["browser-tools-provider", "computer-use-provider"],
  studio: [
    "studio",
    "studio-ui",
    "studio-protocol",
    "studio-adapter-bridge",
    "studio-adapter-omega-agents",
  ],
  servers: [
    "agent-server",
    "bench",
    "bridge-runtime-node",
    "hub",
    "managed-client",
    "sandbox-hosted-provider",
    "sdk",
  ],
  providers: [
    "code-worker-adapter",
    "gateway",
    "langchain-adapter",
    "model-chat-provider",
    "model-provider-adapter",
    "model-response-provider",
    "realtime-adapter",
    "realtime-room-provider",
    "realtime-telephony-provider",
    "realtime-web-provider",
    "robotics-adapter",
    "robotics-ros2-provider",
    "workflow-graph-provider",
    "workflow-local-provider",
    "workflow-runtime-adapter",
  ],
};

/** The extra arguments the root `pnpm test` passes to a package's test script: every package but the CLI and the Hub skips live tests. */
export function testArgs(name) {
  return name === "cli" || name === "hub" ? [] : ["--exclude", "**/*.live.test.ts"];
}

/** The directory names under packages/ whose package.json has a test script. */
export function testedPackages(root = ROOT) {
  return readdirSync(join(root, "packages"), { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && existsSync(join(root, "packages", entry.name, "package.json")),
    )
    .filter(
      (entry) =>
        JSON.parse(readFileSync(join(root, "packages", entry.name, "package.json"), "utf8")).scripts
          ?.test !== undefined,
    )
    .map((entry) => entry.name)
    .sort();
}

function run(names, env) {
  const results = [];
  for (const name of names) {
    const started = performance.now();
    console.log(`\n=== ${name}: pnpm --filter ./packages/${name} test ${testArgs(name).join(" ")}`);
    const child = spawnSync("pnpm", ["--filter", `./packages/${name}`, "test", ...testArgs(name)], {
      cwd: ROOT,
      stdio: "inherit",
      env,
    });
    results.push({
      name,
      status: child.status ?? 1,
      seconds: (performance.now() - started) / 1000,
    });
  }
  console.log("\nWorkspace tests:");
  for (const { name, status, seconds } of results)
    console.log(`  ${status === 0 ? "pass" : "FAIL"}  ${name} (${seconds.toFixed(1)} s)`);
  const failed = results.filter((result) => result.status !== 0).length;
  console.log(`${results.length - failed} of ${results.length} packages passed.`);
  return failed === 0 ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [mode, value] = process.argv.slice(2);
  if (mode === "--list") {
    for (const [shard, names] of Object.entries(SHARDS))
      console.log(`${shard}: ${names.join(" ")}`);
  } else if (mode === "--shard" && Object.hasOwn(SHARDS, value ?? "")) {
    process.exitCode = run(SHARDS[value], process.env);
  } else if (mode === "--quarantined") {
    const names = [
      ...new Set(readQuarantine().map((entry) => entry.package.replace(/^packages\//, ""))),
    ].sort();
    process.exitCode =
      names.length === 0 ? 0 : run(names, { ...process.env, [QUARANTINE_ENV]: "only" });
  } else {
    console.error(
      `usage: workspace-tests.mjs --shard <${Object.keys(SHARDS).join("|")}> | --quarantined | --list`,
    );
    process.exitCode = 2;
  }
}
