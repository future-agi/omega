// Re-runs named lists of existing test files with Object.prototype polluted, and reports every test whose outcome
// changes compared with a clean run of the same files.
//
// Each list (scripts/pollution-sweep.lists.json) names a package and its test files. For each package the files run
// once clean and once per pollution mode (value, accessor, getter, toJSON; see scripts/lib/pollution-harness.mjs),
// except that the value modes (value, value-enumerable) run once per field by default, each field alone with a valid
// value (defaultPollutedValue), so one field that fails validation cannot mask what the others do,
// through the package's vitest.pollution.config.ts, whose setup file (scripts/lib/pollution-setup.mjs) installs the
// pollution around every test and takes it out after every test. A test that passes clean and fails polluted (or the reverse) is reported with the mode and the first
// line of its failure. Accessor and getter runs also record each inherited read and its site (product frames only).
//
//   node scripts/pollution-sweep.mjs --list memory-tenancy --list core-memory
//   node scripts/pollution-sweep.mjs --package packages/memory --file src/mgmt/retention-and-export.test.ts --modes value,accessor
//   node scripts/pollution-sweep.mjs --list memory-all --list core-memory-all --batch --max-workers 4 --out sweep-out
//
// Options:
//   --list <name>         a named list (repeatable)
//   --package <dir> --file <path>   explicit files (repeatable --file) for one package
//   --modes <a,b>         pollution modes (default: value,accessor,getter,toJSON; also value-enumerable, an enumerable
//                         data property as a JSON __proto__ merge creates it)
//   --values <json>       a JSON object of field -> polluted value, replacing defaultPollutedValue for those fields
//                         (P-POLL B2.5: sweep run 4 pollutes scope kinds with rule objects, '{"org":{"maxEvents":0}}');
//                         each key must be a field the run pollutes
//   --fields <a,b>        fields to pollute (default: the harness's DEFAULT_POLLUTION_FIELDS; CONNECTION_AND_GATE_FIELDS
//                         lists the connection, credential, partition and gate fields to name here)
//   --value-all-at-once   value modes pollute every field in one run instead of one run per field
//   --batch               one vitest run per package and mode with every file (default: one run per file)
//   --max-workers <n>     vitest workers (default 2)
//   --out <dir>           where vitest JSON, traces and the report go (default: a new $TMPDIR/omega-pollution-sweep-XXXXXX)
//   --memory-cap-mb <n>   run each vitest under `ulimit -v` of n MiB (default: none)
//
// Exit 0: no test changed outcome. 1: at least one did (listed in report.json and report.md). 2: a run produced no
// results (an infrastructure failure, never counted as a change).

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_POLLUTION_FIELDS } from "./lib/pollution-harness.mjs";

export const MODES = Object.freeze(["value", "value-enumerable", "accessor", "getter", "toJSON"]);
export const DEFAULT_MODES = Object.freeze(["value", "accessor", "getter", "toJSON"]);
const VALUE_MODES = new Set(["value", "value-enumerable"]);
/** Modes whose runs record each inherited read with its call site. */
export const TRACED_MODES = new Set(["accessor", "getter", "value-enumerable"]);
/** Left out of every list run: the harness self-test fails under pollution by design, so it would only add noise to the counts. */
export const NOT_SWEPT = Object.freeze(["src/pollution-harness.test.ts"]);

/**
 * The field sets a mode runs with: one run per field for the value modes (unless --value-all-at-once), else one run
 * with every field (`undefined` = the setup's default list).
 */
export function fieldRunsFor(mode, args) {
  if (VALUE_MODES.has(mode) && args.valueAllAtOnce !== true) return (args.fields ?? DEFAULT_POLLUTION_FIELDS).map((field) => [field]);
  return [args.fields];
}
const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const LISTS_PATH = "scripts/pollution-sweep.lists.json";

export function parseArgs(argv) {
  const args = { lists: [], files: [], package: undefined, modes: [...DEFAULT_MODES], fields: undefined, batch: false, maxWorkers: 2,
    out: undefined, memoryCapMb: undefined, valueAllAtOnce: false, values: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      index += 1;
      return value;
    };
    if (arg === "--list") args.lists.push(next());
    else if (arg === "--file") args.files.push(next());
    else if (arg === "--package") args.package = next();
    else if (arg === "--modes") args.modes = next().split(",").filter(Boolean);
    else if (arg === "--fields") args.fields = next().split(",").filter(Boolean);
    else if (arg === "--values") {
      const raw = next();
      let parsed;
      try { parsed = JSON.parse(raw); } catch { throw new Error("--values must be a JSON object"); }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("--values must be a JSON object");
      // Null prototype: a "__proto__" key stays a field name, and refuses below like any other unknown field.
      args.values = Object.assign(Object.create(null), parsed);
    }
    else if (arg === "--batch") args.batch = true;
    else if (arg === "--value-all-at-once") args.valueAllAtOnce = true;
    else if (arg === "--max-workers") args.maxWorkers = Number(next());
    else if (arg === "--out") args.out = next();
    else if (arg === "--memory-cap-mb") args.memoryCapMb = Number(next());
    else throw new Error(`unknown argument ${arg}`);
  }
  for (const mode of args.modes) if (!MODES.includes(mode)) throw new Error(`unknown mode ${mode}; modes are ${MODES.join(", ")}`);
  for (const field of args.fields ?? []) if (!/^[A-Za-z][A-Za-z0-9_]*$/u.test(field)) throw new Error(`--fields: ${JSON.stringify(field)} is not a field name`);
  for (const field of Object.keys(args.values ?? {})) {
    if (!(args.fields ?? DEFAULT_POLLUTION_FIELDS).includes(field)) throw new Error(`--values: ${JSON.stringify(field)} is not a field this run pollutes`);
  }
  if (!Number.isInteger(args.maxWorkers) || args.maxWorkers < 1) throw new Error("--max-workers must be a positive integer");
  if (args.memoryCapMb !== undefined && (!Number.isInteger(args.memoryCapMb) || args.memoryCapMb < 256)) throw new Error("--memory-cap-mb must be an integer >= 256");
  if (args.files.length > 0 && args.package === undefined) throw new Error("--file needs --package");
  if (args.lists.length === 0 && args.files.length === 0) throw new Error("name at least one --list, or --package with --file");
  return args;
}

function trackedTests(packageDir) {
  const listed = spawnSync("git", ["-C", ROOT, "ls-files", "-z", "--", `${packageDir}/src`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  return listed.stdout.split("\0").filter(Boolean).map((file) => file.slice(packageDir.length + 1));
}

/** The files to run, grouped by package directory, live tests left out. */
export function resolveTargets(args, lists = JSON.parse(readFileSync(join(ROOT, LISTS_PATH), "utf8")).lists) {
  const byPackage = new Map();
  const add = (packageDir, file) => {
    if (/\.live\.test\.ts$/u.test(file) || NOT_SWEPT.includes(file)) return;
    const set = byPackage.get(packageDir) ?? new Set();
    set.add(file);
    byPackage.set(packageDir, set);
  };
  for (const name of args.lists) {
    const list = lists[name];
    if (list === undefined) throw new Error(`no list named ${name} in ${LISTS_PATH}; lists: ${Object.keys(lists).join(", ")}`);
    if (list.files !== undefined) for (const file of list.files) add(list.package, file);
    if (list.match !== undefined) {
      const pattern = new RegExp(list.match, "u");
      for (const file of trackedTests(list.package)) if (pattern.test(file)) add(list.package, file);
    }
  }
  for (const file of args.files) add(args.package, file);
  for (const [packageDir, files] of byPackage) {
    for (const file of files) if (!existsSync(join(ROOT, packageDir, file))) throw new Error(`${packageDir}/${file} does not exist`);
  }
  return new Map([...byPackage].map(([packageDir, files]) => [packageDir, [...files].sort()]));
}

function vitestRun({ packageDir, files, mode, fields, values, out, label, maxWorkers, memoryCapMb }) {
  const outputFile = join(out, `${label}.json`);
  const traceDir = join(out, `trace-${label}`);
  const vitest = join(ROOT, "node_modules", ".bin", "vitest");
  const argv = ["run", "--config", "vitest.pollution.config.ts", "--reporter=json", `--outputFile=${outputFile}`,
    "--exclude", "**/*.live.test.ts", "--maxWorkers", String(maxWorkers), "--minWorkers", "1", ...files];
  const env = { ...process.env, OMEGA_POLLUTION_MODE: mode ?? "", OMEGA_POLLUTION_FIELDS: (fields ?? []).join(",") };
  // value-enumerable is traced too (B2.5): its setup installs an enumerable accessor that behaves as the data property
  // a JSON __proto__ merge writes (a read sees the value, an assignment defines an own property), and records each read.
  if (TRACED_MODES.has(mode)) env.OMEGA_POLLUTION_TRACE = traceDir;
  else delete env.OMEGA_POLLUTION_TRACE;
  if (values !== undefined) env.OMEGA_POLLUTION_VALUES = JSON.stringify(values);
  else delete env.OMEGA_POLLUTION_VALUES;
  const quoted = [vitest, ...argv].map((part) => `'${part.replace(/'/gu, "'\\''")}'`).join(" ");
  const command = memoryCapMb === undefined ? quoted : `ulimit -v ${memoryCapMb * 1024} && exec ${quoted}`;
  const started = Date.now();
  const run = spawnSync("/bin/sh", ["-c", command], { cwd: join(ROOT, packageDir), env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const seconds = Math.round((Date.now() - started) / 100) / 10;
  if (!existsSync(outputFile)) return { ok: false, seconds, status: run.status, stderr: (run.stderr ?? "").slice(-4000), tests: new Map(), traceDir };
  const report = JSON.parse(readFileSync(outputFile, "utf8"));
  const tests = new Map();
  for (const result of report.testResults ?? []) {
    const file = result.name.startsWith(join(ROOT, packageDir)) ? result.name.slice(join(ROOT, packageDir).length + 1) : result.name;
    if ((result.assertionResults ?? []).length === 0 && result.status === "failed") {
      tests.set(`${file} > <file>`, { file, name: "<file>", status: "failed", message: String(result.message ?? "").split("\n")[0] });
    }
    for (const assertion of result.assertionResults ?? []) {
      const name = assertion.fullName ?? assertion.title;
      tests.set(`${file} > ${name}`, { file, name, status: assertion.status, message: String(assertion.failureMessages?.[0] ?? "").split("\n")[0].slice(0, 300) });
    }
  }
  return { ok: true, seconds, status: run.status, tests, traceDir };
}

function readTraces(traceDir) {
  if (!existsSync(traceDir)) return [];
  const reads = [];
  for (const name of readdirSync(traceDir)) {
    for (const line of readFileSync(join(traceDir, name), "utf8").split("\n")) {
      if (line.trim() === "") continue;
      try { reads.push(JSON.parse(line)); } catch { /* a torn last line */ }
    }
  }
  return reads;
}

/** Inherited reads by product site: frames under packages/<pkg>/src (or dist) that are not tests or test support. */
export function productReadSites(reads) {
  const sites = new Map();
  for (const read of reads) {
    const site = String(read.site ?? "");
    if (!/packages\/[^/]+\/(?:src|dist)\//u.test(site) || /\.test\.[cm]?[jt]s|test-support|node_modules/u.test(site)) continue;
    const short = site.replace(/^.*?(packages\/)/u, "$1").replace(/\)$/u, "");
    const fn = /^(.*?) \(/u.exec(site)?.[1] ?? "";
    const key = `${read.field}\u0000${fn}\u0000${short}`;
    const entry = sites.get(key) ?? { field: read.field, fn, site: short, tests: new Set() };
    entry.tests.add(read.test);
    sites.set(key, entry);
  }
  return [...sites.values()].map((entry) => ({ ...entry, tests: entry.tests.size })).sort((a, b) => a.site.localeCompare(b.site));
}

/** Tests whose status differs between the clean run and a polluted run. */
export function outcomeChanges(clean, polluted, mode) {
  const changes = [];
  for (const [key, test] of polluted) {
    const before = clean.get(key);
    if (before === undefined) changes.push({ mode, file: test.file, test: test.name, clean: "absent", polluted: test.status, message: test.message });
    else if (before.status !== test.status) changes.push({ mode, file: test.file, test: test.name, clean: before.status, polluted: test.status, message: test.message });
  }
  for (const [key, test] of clean) {
    if (!polluted.has(key)) changes.push({ mode, file: test.file, test: test.name, clean: test.status, polluted: "absent", message: "" });
  }
  return changes;
}

function markdown(report) {
  const lines = [`# Pollution sweep`, "", `Modes: ${report.modes.join(", ")}. Fields: ${report.fields ?? "default"}.`, ""];
  for (const pkg of report.packages) {
    lines.push(`## ${pkg.package}`, "", `${pkg.files.length} files, ${pkg.cleanTests} tests clean (${pkg.cleanFailed} failing clean).`, "");
    lines.push("| mode | runs | tests changed | seconds |", "|---|---|---|---|");
    for (const mode of pkg.modes) lines.push(`| ${mode.mode}${mode.perField ? " (one field per run)" : ""} | ${mode.runs} | ${mode.changes.length} | ${mode.seconds} |`);
    lines.push("");
    for (const mode of pkg.modes.filter((entry) => entry.perField)) {
      const byField = new Map();
      for (const change of mode.changes) byField.set(change.field, (byField.get(change.field) ?? 0) + 1);
      if (byField.size > 0) lines.push(`${mode.mode}, tests changed per field: ${[...byField].map(([field, count]) => `${field} ${count}`).join(", ")}`, "");
    }
    for (const mode of pkg.modes) {
      for (const change of mode.changes) {
        lines.push(`- **${change.mode}**${change.field === undefined ? "" : ` (\`${change.field}\`)`} \`${change.file}\` > ${change.test}: ${change.clean} -> ${change.polluted}. ${change.message}`);
      }
    }
    if (pkg.readSites.length > 0) {
      lines.push("", "Inherited reads (accessor/getter runs), by product site:", "");
      for (const site of pkg.readSites) lines.push(`- \`${site.field}\` at \`${site.site}\` (${site.fn || "?"}), ${site.tests} test(s)`);
    }
    for (const failure of pkg.infrastructure) lines.push(`- INFRASTRUCTURE: ${failure}`);
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

export function sweep(args) {
  const out = resolve(args.out ?? mkdtempSync(join(tmpdir(), "omega-pollution-sweep-")));
  mkdirSync(out, { recursive: true });
  const targets = resolveTargets(args);
  const report = { protocol: "omega-pollution-sweep-report/v1", out, modes: args.modes, fields: args.fields?.join(",") ?? null, packages: [] };
  let infrastructure = false;
  for (const [packageDir, files] of targets) {
    const slug = packageDir.replace(/[^a-z0-9]+/giu, "-");
    const groups = args.batch ? [files] : files.map((file) => [file]);
    const pkg = { package: packageDir, files, cleanTests: 0, cleanFailed: 0, modes: [], readSites: [], infrastructure: [] };
    const clean = new Map();
    for (const [index, group] of groups.entries()) {
      const run = vitestRun({ packageDir, files: group, mode: undefined, fields: args.fields, out, label: `${slug}-clean-${index}`, maxWorkers: args.maxWorkers, memoryCapMb: args.memoryCapMb });
      if (!run.ok) { infrastructure = true; pkg.infrastructure.push(`clean run of ${group.join(" ")} produced no results (exit ${run.status}): ${run.stderr.split("\n").slice(-3).join(" ")}`); }
      for (const [key, test] of run.tests) clean.set(key, test);
      console.error(`pollution-sweep: ${packageDir} clean ${group.length === 1 ? group[0] : `${group.length} files`} ${run.seconds}s`);
    }
    pkg.cleanTests = clean.size;
    pkg.cleanFailed = [...clean.values()].filter((test) => test.status === "failed").length;
    const reads = [];
    for (const mode of args.modes) {
      const fieldRuns = fieldRunsFor(mode, args);
      const perField = VALUE_MODES.has(mode) && args.valueAllAtOnce !== true;
      const changes = [];
      let seconds = 0;
      for (const fields of fieldRuns) {
        const polluted = new Map();
        const tag = perField ? `${mode}-${fields[0]}` : mode;
        for (const [index, group] of groups.entries()) {
          const values = args.values === undefined ? undefined : Object.fromEntries(Object.entries(args.values).filter(([field]) => fields === undefined || fields.includes(field)));
          const run = vitestRun({ packageDir, files: group, mode, fields, values, out, label: `${slug}-${tag}-${index}`, maxWorkers: args.maxWorkers, memoryCapMb: args.memoryCapMb });
          seconds += run.seconds;
          if (!run.ok) {
            // No results is itself an outcome change when the clean run had results: every test of the group changed.
            for (const file of group) polluted.set(`${file} > <file>`, { file, name: "<file>", status: "failed", message: `no results under ${tag} (exit ${run.status}): ${run.stderr.split("\n").filter(Boolean).slice(-1)[0] ?? ""}` });
          }
          for (const [key, test] of run.tests) polluted.set(key, test);
          reads.push(...readTraces(run.traceDir));
          console.error(`pollution-sweep: ${packageDir} ${tag} ${group.length === 1 ? group[0] : `${group.length} files`} ${run.seconds}s`);
        }
        const groupFiles = new Set(groups.flat());
        const scopedClean = new Map([...clean].filter(([, test]) => groupFiles.has(test.file)));
        changes.push(...outcomeChanges(scopedClean, polluted, mode)
          .filter((change) => !(change.test === "<file>" && change.clean === "absent" && clean.has(`${change.file} > <file>`)))
          .map((change) => (perField ? { ...change, field: fields[0] } : change)));
      }
      pkg.modes.push({ mode, runs: groups.length * fieldRuns.length, seconds: Math.round(seconds), changes, ...(perField ? { perField: true } : {}) });
    }
    pkg.readSites = productReadSites(reads);
    report.packages.push(pkg);
  }
  writeFileSync(join(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(out, "report.md"), markdown(report));
  const changed = report.packages.some((pkg) => pkg.modes.some((mode) => mode.changes.length > 0));
  return { report, exitCode: infrastructure ? 2 : changed ? 1 : 0 };
}

const directRun = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (directRun) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`pollution-sweep: ${error.message}`);
    process.exit(2);
  }
  const { report, exitCode } = sweep(args);
  for (const pkg of report.packages) {
    console.log(`${pkg.package}: ${pkg.files.length} files, ${pkg.cleanTests} tests; `
      + pkg.modes.map((mode) => `${mode.mode} ${mode.changes.length} changed`).join(", ")
      + `; ${pkg.readSites.length} inherited-read sites`);
  }
  console.log(`report: ${join(report.out, "report.md")}`);
  process.exitCode = exitCode;
}
