// Runs every test file of the Python bridge (sdks/python/omega_bridge/**/test_*.py) as the script it is, three at a time, in the venv
// of its fixture (setup-venvs.sh), with the arguments it declares. Run after `pnpm build` (the bridge's dist assets).
// The persistence tests need a venv setup-venvs.sh builds only when named: langgraph-python-postgres.
//   node scripts/python-fixtures/bridge-tests.mjs [--known-failures] [part of a file name...]
// The files bridge-tests-known-failures.json names are left out, and named, up to the last day each one gives (`until`, UTC);
// then they run again. --known-failures runs only those left out, and fails when one of them passes, so the list can only shrink.
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const BRIDGE = path.join(REPO, "sdks/python/omega_bridge");
const DIST = path.join(REPO, "packages/studio-adapter-bridge/dist");
const KNOWN = path.join(REPO, "scripts/python-fixtures/bridge-tests-known-failures.json");
const FILE_TIMEOUT_MS = 600_000;
const AT_A_TIME = 3;
const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

/** The test files, relative to the bridge folder. */
export function bridgeTestFiles() {
  const listed = spawnSync("git", ["ls-files", "sdks/python/omega_bridge"], {
    cwd: REPO,
    encoding: "utf8",
  });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  return listed.stdout
    .split("\n")
    .filter((file) => /\/test_[^/]*\.py$/u.test(file))
    .map((file) => path.relative("sdks/python/omega_bridge", file))
    .sort();
}

/** Each file the list names, with the `reason` it is left out and the last day (`until`, UTC). */
export const listedFailures = () => JSON.parse(readFileSync(KNOWN, "utf8")).files;

/** The files left out on the day `day`. */
export const knownFailures = (day = new Date().toISOString().slice(0, 10)) =>
  Object.entries(listedFailures()).flatMap(([file, { until }]) => (day <= until ? [file] : []));

/**
 * The venv a file runs in: its fixture's own one, else LangGraph's, which the bridge's own tests bind. The persistence tests
 * need Postgres beside it.
 */
const venvOf = (file) =>
  file.startsWith("test_persistence_backend_")
    ? "langgraph-python-postgres"
    : (["google-adk", "strands", "openai-agents", "autogen"].find((name) =>
        file.startsWith(`fixtures/${name}/`),
      ) ?? "langgraph-python");

/** The arguments a file asks for, bound to the built bridge: argparse names the required ones when it is started without them. */
function boundArgs(usage, source, out) {
  const required = /the following arguments are required: (.+)/u.exec(usage)?.[1];
  if (required === undefined) return undefined;
  const names = required.split(", ").map((name) => name.replace(/^--/u, ""));
  if (source.includes('"--suite"')) names.push("suite");
  const values = {
    "bridge-root": () => DIST,
    bootstrap: () => path.join(DIST, "omega_bridge/bootstrap.py"),
    fixture: () => path.join(BRIDGE, "fixtures/langgraph-python"),
    "registry-sha256": () => sha256(path.join(DIST, "omega_bridge/registry.py")),
    "bootstrap-sha256": () => sha256(path.join(DIST, "omega_bridge/bootstrap.py")),
    "adapter-sha256": () => sha256(path.join(DIST, "omega_bridge/adapters/langgraph.py")),
    out: () => path.join(out, "report.json"),
    suite: () => "all",
    expect: () => "fixed",
  };
  return [...new Set(names)].flatMap((name) => {
    if (!Object.hasOwn(values, name))
      throw new Error(`no value for the argument --${name} of a bridge test`);
    return [`--${name}`, values[name]()];
  });
}

const total = (output, pattern) =>
  [...output.matchAll(pattern)].reduce((sum, match) => sum + Number(match[1]), 0);

/** Whether the output shows at least one test that ran: a file that ran nothing, or skipped all it has, must not count as passed. */
export const ranSomething = (output) =>
  /^(?:PASS|✓)/mu.test(output) ||
  total(output, /^Ran (\d+) tests?/gmu) > total(output, /^(?:OK|FAILED) \(.*?\bskipped=(\d+)/gmu);

async function run(file, venvs) {
  const source = readFileSync(path.join(BRIDGE, file), "utf8");
  const python = path.join(venvs, venvOf(file), "bin/python");
  if (!existsSync(python)) throw new Error(`no ${venvOf(file)} venv in ${venvs} (setup-venvs.sh)`);
  const home = mkdtempSync(path.join(tmpdir(), "omega-bridge-tests-"));
  const cwd = path.dirname(path.join(BRIDGE, file));
  const script = path.basename(file);
  const args = source.includes("__main__") ? [script] : ["-m", "unittest", script];
  const started = Date.now();
  try {
    const start = (more) =>
      new Promise((done) =>
        execFile(
          python,
          [...args, ...more],
          {
            cwd,
            encoding: "utf8",
            timeout: FILE_TIMEOUT_MS,
            maxBuffer: 64 * 1024 * 1024,
            env: {
              PATH: process.env.PATH,
              HOME: home,
              TMPDIR: process.env.TMPDIR ?? tmpdir(),
              OMEGA_TELEMETRY: "0",
              PYTHONDONTWRITEBYTECODE: "1",
              PYTHONPATH: [path.join(REPO, "sdks/python"), BRIDGE, cwd].join(path.delimiter),
            },
          },
          (error, stdout, stderr) =>
            done({
              status: error === null ? 0 : (error.code ?? error.signal),
              output: `${stdout}${stderr}`,
            }),
        ),
      );
    const bare = await start([]);
    const bound = bare.status === 2 ? boundArgs(bare.output, source, home) : undefined;
    const { status, output } = bound === undefined ? bare : await start(bound);
    return {
      passed: status === 0 && ranSomething(output),
      status,
      output,
      seconds: Math.round((Date.now() - started) / 1000),
    };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

async function main(argv) {
  const venvs = process.env.OMEGA_PYTHON_FIXTURE_VENVS;
  if (!venvs)
    throw new Error("OMEGA_PYTHON_FIXTURE_VENVS must name the directory setup-venvs.sh filled");
  if (!existsSync(path.join(DIST, "omega_bridge/bootstrap.py")))
    throw new Error("run `pnpm build` first");
  const onlyKnown = argv.includes("--known-failures");
  const parts = argv.filter((arg) => !arg.startsWith("--"));
  const known = new Set(knownFailures());
  const files = bridgeTestFiles().filter(
    (file) =>
      known.has(file) === onlyKnown &&
      (parts.length === 0 || parts.some((part) => file.includes(part))),
  );
  const wrong = [];
  const left = [...files];
  await Promise.all(
    Array.from({ length: AT_A_TIME }, async () => {
      for (let file = left.shift(); file !== undefined; file = left.shift()) {
        const { passed, status, output, seconds } = await run(file, venvs);
        console.log(`${passed ? "ok  " : "FAIL"} ${file} (${seconds} s)`);
        if (passed !== onlyKnown) continue;
        wrong.push(file);
        if (!passed) console.log(`exit ${status}\n${output.slice(-6000)}`);
      }
    }),
  );
  if (!onlyKnown)
    for (const file of known) console.log(`left out: ${file}: ${listedFailures()[file].reason}`);
  console.log(
    `${files.length} files, ${wrong.length} ${onlyKnown ? "of them pass and must leave bridge-tests-known-failures.json" : "failed"}`,
  );
  if (files.length === 0 && !onlyKnown) return 1;
  return wrong.length === 0 ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  process.exitCode = await main(process.argv.slice(2));
