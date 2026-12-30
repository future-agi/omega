#!/usr/bin/env node
// The workspace package tests, split into the shards of ci.yml's workspace-tests job, and the quarantined test files.
//   node scripts/workspace-tests.mjs --shard <name>                              runs one shard's test commands; the shards together run what the root `pnpm test` does
//   node scripts/workspace-tests.mjs --quarantined [--shard <name>] [--fail-on-pass]
//     runs only the quarantined entries (all shards or one shard); with --fail-on-pass, exits 1 if any non-flaky
//     quarantined entry (or test-level entry's listed tests) now passes cleanly
//   node scripts/workspace-tests.mjs --list                                      prints each shard and its test commands
//   node scripts/workspace-tests.mjs --needs --shard <name>                      prints what the shard's machine needs, one `<need>=true|false` line each
// Each command runs whether or not an earlier one failed; the summary lists every result and the exit code is 1 if any failed.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  QUARANTINE_ENV,
  QUARANTINE_EXCLUDE_ENV,
  isEntryActive,
  readQuarantine,
  testDir,
} from "./lib/test-quarantine.mjs";
import { TEST_CASES_ENV } from "./lib/test-cases.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Entries whose tests terminate their own process group on Linux and must run in an isolated session.
const ISOLATED_QUARANTINED_FILES = new Map([["cli", ["src/hub/hub-check.test.ts"]]]);
/** The shard that checks a package's isolated quarantined files. They take minutes, so another shard checks the rest. */
const ISOLATED_QUARANTINE_SHARDS = new Map([["cli", "cli-hub"]]);

/** The agent-harness file that runs on a shard of its own (see the agent-harness shards below). */
const AGENT_HARNESS_SERIAL = "src/agents/memory-fault-matrix.test.ts";

/** Vitest's own split of one package's test files: part `index` of `count`. The parts together run every file once. */
const part = (name, index, count, args = []) => ({
  name,
  args: [...args, `--shard=${index}/${count}`],
});

/** `count` shards named `<prefix>-<index>`, each holding the commands `commands(index, count)` returns. */
const split = (prefix, count, commands) =>
  Object.fromEntries(
    Array.from({ length: count }, (_, index) => [
      `${prefix}-${index + 1}`,
      [commands(index + 1, count)].flat(),
    ]),
  );
const whole = (...names) => names.map((name) => ({ name }));

// Each shard is one CI job: an install, the packages build-workspace built, then its test commands one after the other. A
// command is a package's test script, or one of its parts. The parts were sized from each file's CI time (December 2026)
// so that a shard's commands take about five minutes; vitest splits by file, so a part is never shorter than its slowest
// file. When one grows well past that, raise its count here and list the new shards in ci.yml's matrix;
// workspace-tests.test.mjs fails if a part is missing.
export const SHARDS = {
  ...split("core", 14, (index, count) => part("core", index, count)),
  // The CLI's parts skip the build that its test:parallel script starts with: build-workspace's is the same one. The
  // package's own setting is half the host's cores, for a developer's machine. Two workers here: with three, the four cores
  // were so busy that a worker's call to vitest timed out ("onTaskUpdate"), which fails the shard.
  ...split("cli", 32, (index, count) => ({
    ...part("cli", index, count, ["--maxWorkers=2"]),
    script: "test:parallel:built",
  })),
  // The CLI's files that take minutes each, three to a shard, so each has a worker from the start and the shard takes as long
  // as its slowest file. In the parts above, one could wait behind others and double its shard's time.
  ...split("cli-long", 4, (index, count) => ({
    ...part("cli", index, count, ["--maxWorkers=3"]),
    script: "test:long",
  })),
  // The CLI's longest files, up to ten minutes each: every shard runs all of them, and its own part of each one's tests.
  ...split("cli-cases", 3, (index, count) => ({
    name: "cli",
    script: "test:cases",
    args: ["--maxWorkers=3"],
    cases: `${index}/${count}`,
  })),
  // One test of this file is most of its time and starts processes enough for the whole machine.
  "cli-help": [{ name: "cli", script: "test:help" }],
  // The CLI's other groups, which its test script runs before and after test:parallel, one test file at a time. The parts
  // of test:tui-serial run on machines of their own, so each file still has its host to itself.
  ...split("cli-serial", 4, (index, count) => ({
    ...part("cli", index, count),
    script: "test:tui-serial",
  })),
  // The CLI's quarantine takes longer than these groups: cli-hub checks the isolated file, cli-browser the others.
  "cli-hub": [{ name: "cli", script: "test:hub-serial" }],
  "cli-browser": [
    { name: "cli", script: "test:launcher-proxy" },
    { name: "cli", script: "test:browser" },
  ],
  ...split("memory", 3, (index, count) => part("memory", index, count)),
  // The fault matrix bounds a cancel to a second, and the session's fsync alone takes longer on a shard beside the files
  // that launch the CLI and write to disk. It runs on a machine of its own; the parts split the other files.
  ...split("agent-harness", 4, (index, count) =>
    part("agent-harness", index, count, ["--exclude", AGENT_HARNESS_SERIAL]),
  ),
  "agent-harness-serial": [{ name: "agent-harness", args: [AGENT_HARNESS_SERIAL] }],
  ...split("browser", 3, (index, count) => part("browser-tools-provider", index, count)),
  "computer-use": whole("computer-use-provider"),
  // Studio's config runs one file on its own, in the project studio-serial. Vitest refuses more parts than a project
  // has files, so the parts split the project studio and studio-serial runs whole.
  ...split("studio", 10, (index, count) => part("studio", index, count, ["--project", "studio"])),
  "studio-serial": [{ name: "studio", args: ["--project", "studio-serial"] }],
  ...split("studio-ui", 2, (index, count) => part("studio-ui", index, count)),
  "studio-adapters": whole(
    "studio-protocol",
    "studio-adapter-bridge",
    "studio-adapter-omega-agents",
  ),
  ...split("servers", 14, (index, count) => part("agent-server", index, count)),
  "server-packages": whole(
    "bridge-runtime-node",
    "hub",
    "managed-client",
    "sandbox-hosted-provider",
    "sdk",
  ),
  bench: whole("bench"),
  "providers-1": whole(
    "code-worker-adapter",
    "gateway",
    "langchain-adapter",
    "model-chat-provider",
    "model-provider-adapter",
    "model-response-provider",
  ),
  "providers-2": whole(
    "realtime-adapter",
    "realtime-room-provider",
    "realtime-soniox-provider",
    "realtime-telephony-provider",
    "realtime-web-provider",
  ),
  "providers-3": whole(
    "robotics-adapter",
    "robotics-ros2-provider",
    "workflow-graph-provider",
    "workflow-local-provider",
    "workflow-runtime-adapter",
  ),
};

/**
 * What a package's tests need beyond the install and the build, or one script's of a package: `browser`, Playwright's
 * Chromium with its libraries, and `asgi`, the hash-locked Python venvs. A test that misses one of them skips instead of
 * failing, so workspace-tests.test.mjs checks this list against what the test files name.
 */
export const TEST_NEEDS = {
  "agent-harness": ["browser"],
  "agent-server": ["asgi"],
  "browser-tools-provider": ["browser"],
  "cli test:browser": ["browser"],
  "computer-use-provider": ["browser"],
  "studio-adapter-bridge": ["asgi"],
};
/** What a package's quarantined tests need: without its browser, one that is fixed would still fail, and stay listed. */
export const QUARANTINE_NEEDS = { cli: ["browser"], studio: ["browser"] };
export const NEEDS = ["browser", "asgi"];

/** The needs of `shard`, each `true` or `false`. */
export function shardNeeds(shard, shards = SHARDS) {
  const needed = new Set([
    ...shards[shard].flatMap(({ name, script }) => [
      ...(TEST_NEEDS[name] ?? []),
      ...(TEST_NEEDS[`${name} ${script}`] ?? []),
    ]),
    ...quarantineChecks(shard, shards).flatMap((name) => QUARANTINE_NEEDS[name] ?? []),
  ]);
  return Object.fromEntries(NEEDS.map((need) => [need, needed.has(need)]));
}

/** The pnpm arguments of one command of a shard. */
export function commandArgs({ name, script = "test", args = [] }) {
  return ["--filter", `./packages/${name}`, script, ...testArgs(name), ...args];
}

/** The variables one command of a shard adds to the environment. */
export function commandEnv({ cases }) {
  return cases === undefined ? {} : { [TEST_CASES_ENV]: cases };
}

/** The last shard that runs each package, by package name. */
function lastShards(shards) {
  return new Map(
    Object.entries(shards).flatMap(([key, commands]) => commands.map(({ name }) => [name, key])),
  );
}

/** The one shard that checks a quarantine entry: the last that runs its package, or the one for its isolated files. */
export function quarantineShard(entry, shards = SHARDS) {
  const name = entry.package.replace(/^packages\//, "");
  return ISOLATED_QUARANTINED_FILES.get(name)?.includes(entry.file)
    ? ISOLATED_QUARANTINE_SHARDS.get(name)
    : lastShards(shards).get(name);
}

/** The packages whose quarantine `shard` checks, all of it or its isolated files. */
export function quarantineChecks(shard, shards = SHARDS) {
  return [...lastShards(shards)]
    .filter(([name, key]) => key === shard || ISOLATED_QUARANTINE_SHARDS.get(name) === shard)
    .map(([name]) => name);
}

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

/** Active quarantine entries for `packageName` on `platform` and `env`. */
export function activeEntriesForPackage(
  packageName,
  entries = readQuarantine(),
  platform = process.platform,
  env = process.env,
) {
  const key = `packages/${packageName}`;
  return entries.filter((entry) => entry.package === key && isEntryActive(entry, platform, env));
}

/** Splits active quarantine entries into those enforced by --fail-on-pass and intermittent flaky entries exempted from it. */
export function partitionEnforcedEntries(entries) {
  const enforced = [];
  const flaky = [];
  for (const entry of entries) {
    if (entry.flaky === true) flaky.push(entry);
    else enforced.push(entry);
  }
  return { enforced, flaky };
}

/**
 * Inspects a Vitest JSON report against active quarantine entries and returns descriptions of any non-flaky quarantined
 * whole-file entry that passed in full or any test-level entry whose quarantined tests passed (or are missing).
 */
export function findUnexpectedPasses(entries, report, root = ROOT) {
  const byFile = new Map();
  for (const result of report?.testResults ?? []) {
    byFile.set(resolve(result.name), result);
  }
  const unexpected = [];
  for (const entry of entries) {
    if (entry.flaky === true) continue;
    const abs = resolve(root, entry.package, entry.file);
    const result = byFile.get(abs);
    if (!result) {
      unexpected.push(`${entry.package}/${entry.file}: missing from Vitest JSON report`);
      continue;
    }
    const assertions = result.assertionResults ?? [];
    if (Array.isArray(entry.tests) && entry.tests.length > 0) {
      const byName = new Map(assertions.map((item) => [item.fullName, item]));
      for (const testName of entry.tests) {
        const item = byName.get(testName);
        if (!item) {
          unexpected.push(
            `${entry.package}/${entry.file} > ${testName}: test name missing from report`,
          );
        } else if (item.status === "passed") {
          unexpected.push(`${entry.package}/${entry.file} > ${testName}`);
        }
      }
    } else if (result.status === "passed") {
      unexpected.push(`${entry.package}/${entry.file} (${assertions.length} passing tests)`);
    }
  }
  return unexpected;
}

function runIsolatedFile(name, file, env, jsonOut, timeoutMs = 300_000) {
  const args = [
    "--filter",
    `./packages/${name}`,
    "exec",
    "vitest",
    "run",
    file,
    ...(jsonOut ? ["--reporter=json", `--outputFile=${jsonOut}`] : []),
  ];
  return new Promise((resolvePromise) => {
    const child = spawn("pnpm", args, {
      cwd: ROOT,
      stdio: "inherit",
      env: { ...env, [QUARANTINE_ENV]: "only", [QUARANTINE_EXCLUDE_ENV]: "" },
      detached: true,
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      }
    }, timeoutMs);
    const cleanupGroup = () => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      }
    };
    child.once("error", () => {
      clearTimeout(timer);
      cleanupGroup();
      resolvePromise({ status: 1, timedOut });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      cleanupGroup();
      resolvePromise({ status: timedOut ? 124 : (code ?? 1), timedOut });
    });
  });
}

/** The quarantined files `env` leaves out, because another shard checks them. */
const excludedFiles = (env) => (env[QUARANTINE_EXCLUDE_ENV] ?? "").split(",").filter(Boolean);

async function run(commands, env) {
  const results = [];
  for (const command of commands) {
    const { name } = command;
    const args = commandArgs(command);
    // The package alone names its whole test script; a part is named by its script and arguments too.
    const label = [
      name,
      ...(command.script ? [command.script] : []),
      ...(command.args ?? []),
      ...Object.entries(commandEnv(command)).map(([key, value]) => `${key}=${value}`),
    ].join(" ");
    const started = performance.now();
    const elsewhere = excludedFiles(env);
    const isolated =
      env[QUARANTINE_ENV] === "only"
        ? (ISOLATED_QUARANTINED_FILES.get(name) ?? []).filter((file) => !elsewhere.includes(file))
        : [];
    const pkgEnv = {
      ...env,
      ...commandEnv(command),
      ...(isolated.length > 0
        ? { [QUARANTINE_EXCLUDE_ENV]: [...elsewhere, ...isolated].join(",") }
        : {}),
    };
    console.log(`\n=== ${name}: pnpm ${args.join(" ")}`);
    const child = spawnSync("pnpm", args, {
      cwd: ROOT,
      stdio: "inherit",
      env: pkgEnv,
    });
    let status = child.status ?? 1;
    for (const file of isolated) {
      console.log(`\n=== ${name} (isolated): vitest run ${file}`);
      const iso = await runIsolatedFile(name, file, env, undefined);
      if ((iso.status ?? 1) !== 0) status = iso.status ?? 1;
    }
    results.push({
      label,
      status,
      seconds: (performance.now() - started) / 1000,
    });
  }
  console.log("\nWorkspace tests:");
  for (const { label, status, seconds } of results)
    console.log(`  ${status === 0 ? "pass" : "FAIL"}  ${label} (${seconds.toFixed(1)} s)`);
  const failed = results.filter((result) => result.status !== 0).length;
  console.log(`${results.length - failed} of ${results.length} test commands passed.`);
  return failed === 0 ? 0 : 1;
}

async function runFailOnPass(names, entries, env) {
  const dir = mkdtempSync(join(tmpdir(), "omega-quarantine-audit-"));
  const unexpectedAll = [];
  const missingReports = [];
  let skippedFlaky = 0;
  try {
    for (const name of names) {
      const pkgEntries = activeEntriesForPackage(name, entries, process.platform, env);
      if (pkgEntries.length === 0) continue;
      const { enforced: enforcedEntries, flaky: flakyEntries } =
        partitionEnforcedEntries(pkgEntries);
      skippedFlaky += flakyEntries.length;
      if (enforcedEntries.length === 0) {
        console.log(
          `\n=== ${name} (quarantine audit): skipped ${flakyEntries.length} flaky quarantined ${flakyEntries.length === 1 ? "entry" : "entries"}`,
        );
        continue;
      }
      const flakyFiles = flakyEntries.map((entry) => entry.file);
      const isolatedSet = new Set(
        (ISOLATED_QUARANTINED_FILES.get(name) ?? []).filter((file) =>
          enforcedEntries.some((entry) => entry.file === file),
        ),
      );
      const batchEntries = enforcedEntries.filter((entry) => !isolatedSet.has(entry.file));
      if (batchEntries.length > 0) {
        const jsonOut = join(dir, `${name}.json`);
        const batchEnv = {
          ...env,
          [QUARANTINE_ENV]: "only",
          [QUARANTINE_EXCLUDE_ENV]: [...excludedFiles(env), ...isolatedSet, ...flakyFiles].join(
            ",",
          ),
        };
        const pkgTestDir = testDir(join(ROOT, "packages", name));
        const dirArgs = pkgTestDir === "." ? [] : ["--dir", pkgTestDir];
        console.log(
          `\n=== ${name} (quarantine audit, ${batchEntries.length} entries): vitest run ${[...dirArgs, ...testArgs(name)].join(" ")}`,
        );
        spawnSync(
          "pnpm",
          [
            "--filter",
            `./packages/${name}`,
            "exec",
            "vitest",
            "run",
            ...dirArgs,
            ...testArgs(name),
            "--reporter=json",
            `--outputFile=${jsonOut}`,
          ],
          { cwd: ROOT, stdio: "inherit", env: batchEnv },
        );
        if (!existsSync(jsonOut)) {
          missingReports.push(`${name}: missing JSON report at ${jsonOut}`);
        } else {
          const report = JSON.parse(readFileSync(jsonOut, "utf8"));
          unexpectedAll.push(...findUnexpectedPasses(batchEntries, report, ROOT));
        }
      }
      for (const file of isolatedSet) {
        const isoEntries = enforcedEntries.filter((entry) => entry.file === file);
        const isoOut = join(dir, `${name}-iso-${file.replaceAll("/", "_")}.json`);
        console.log(`\n=== ${name} (isolated quarantine audit): vitest run ${file}`);
        const child = await runIsolatedFile(name, file, env, isoOut);
        if (existsSync(isoOut)) {
          const report = JSON.parse(readFileSync(isoOut, "utf8"));
          unexpectedAll.push(...findUnexpectedPasses(isoEntries, report, ROOT));
        } else if (child.status === 0) {
          unexpectedAll.push(`packages/${name}/${file}: exited 0 with no JSON report`);
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (missingReports.length > 0) {
    console.error("\nQuarantine enforcement failed (missing test reports):");
    for (const item of missingReports) console.error(`  - ${item}`);
    return 1;
  }
  if (unexpectedAll.length > 0) {
    console.error(
      "\nQuarantine enforcement failed — quarantined entries now pass and must be removed from test/quarantine.json:",
    );
    for (const item of unexpectedAll) console.error(`  - ${item}`);
    return 1;
  }
  const flakyNote =
    skippedFlaky > 0
      ? ` (${skippedFlaky} flaky ${skippedFlaky === 1 ? "entry" : "entries"} exempted from --fail-on-pass)`
      : "";
  console.log(
    `\nQuarantine enforcement passed: every active quarantined entry/test still fails on this platform${flakyNote}.`,
  );
  return 0;
}

export function parseArgs(argv) {
  let mode = null;
  let shard = null;
  let failOnPass = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--list") mode = "list";
    else if (arg === "--quarantined") mode = "quarantined";
    else if (arg === "--needs") mode = "needs";
    else if (arg === "--fail-on-pass") failOnPass = true;
    else if (arg === "--shard") {
      shard = argv[++i] ?? null;
      if (mode === null) mode = "shard";
    } else {
      return { mode: "invalid", shard: null, failOnPass: false };
    }
  }
  return { mode, shard, failOnPass };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { mode, shard, failOnPass } = parseArgs(process.argv.slice(2));
  if (mode === "list") {
    for (const [shardName, commands] of Object.entries(SHARDS))
      for (const command of commands)
        console.log(
          `${shardName}: ${Object.entries(commandEnv(command))
            .map(([key, value]) => `${key}=${value} `)
            .join("")}pnpm ${commandArgs(command).join(" ")}`,
        );
  } else if (mode === "needs" && Object.hasOwn(SHARDS, shard ?? "")) {
    for (const [need, value] of Object.entries(shardNeeds(shard))) console.log(`${need}=${value}`);
  } else if (mode === "shard" && Object.hasOwn(SHARDS, shard ?? "")) {
    process.exitCode = await run(SHARDS[shard], process.env);
  } else if (mode === "quarantined" && (shard === null || Object.hasOwn(SHARDS, shard))) {
    const all = readQuarantine();
    const entries = all.filter((entry) => shard === null || quarantineShard(entry) === shard);
    // Vitest finds the quarantined files by itself, so it is told which of them another shard checks.
    const env = {
      ...process.env,
      [QUARANTINE_EXCLUDE_ENV]: all
        .filter(
          (entry) =>
            !entries.includes(entry) && entries.some((own) => own.package === entry.package),
        )
        .map((entry) => entry.file)
        .join(","),
    };
    const names = [
      ...new Set(
        entries
          .filter((entry) => isEntryActive(entry, process.platform, process.env))
          .map((entry) => entry.package.replace(/^packages\//, "")),
      ),
    ].sort();
    if (names.length === 0) {
      console.log(
        shard === null
          ? "No active quarantined entries on this platform."
          : `No active quarantined entries for shard "${shard}" to check on this platform.`,
      );
      process.exitCode = 0;
    } else if (failOnPass) {
      process.exitCode = await runFailOnPass(names, entries, env);
    } else {
      process.exitCode = await run(
        names.map((name) => ({ name })),
        { ...env, [QUARANTINE_ENV]: "only" },
      );
    }
  } else {
    console.error(
      `usage: workspace-tests.mjs --shard <${Object.keys(SHARDS).join("|")}> | --quarantined [--shard <name>] [--fail-on-pass] | --needs --shard <name> | --list`,
    );
    process.exitCode = 2;
  }
}
