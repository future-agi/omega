import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tuiSimulationRunsDir } from "./runtime-paths.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const programDir = resolve(here, "..");

const args = process.argv.slice(2);
let runsDir = process.env.TUI_SIM_RUNS_DIR ?? tuiSimulationRunsDir();
let force = false;
let limit = Number(process.env.TUI_SIM_SNAPSHOT_HISTORY_LIMIT ?? 0);

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--runs-dir") {
    runsDir = args[++i] ?? runsDir;
  } else if (arg === "--force") {
    force = true;
  } else if (arg === "--limit") {
    limit = Number(args[++i] ?? limit);
  } else if (arg === "--help" || arg === "-h") {
    console.error("usage: node snapshot-history.mjs [--runs-dir dir] [--force] [--limit n]");
    process.exit(2);
  } else {
    console.error(`unknown option: ${arg}`);
    process.exit(2);
  }
}

runsDir = resolve(runsDir);
limit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;

function walkFiles(root, predicate, out = []) {
  if (!existsSync(root)) return out;
  for (const name of readdirSync(root)) {
    const path = resolve(root, name);
    let stat;
    try {
      stat = statSync(path);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      walkFiles(path, predicate, out);
    } else if (predicate(path)) {
      out.push(path);
    }
  }
  return out;
}

const rawFiles = walkFiles(runsDir, (path) =>
  path.endsWith(".raw") &&
  !path.endsWith(".screen.raw") &&
  !path.includes(".screen."),
).sort((a, b) => {
  try {
    return statSync(b).mtimeMs - statSync(a).mtimeMs;
  } catch {
    return 0;
  }
});

const selected = limit > 0 ? rawFiles.slice(0, limit) : rawFiles;
let written = 0;
let skipped = 0;
let failed = 0;
const failures = [];

for (const rawPath of selected) {
  const outPath = `${rawPath}.screen.json`;
  if (!force && existsSync(outPath)) {
    skipped += 1;
    continue;
  }
  mkdirSync(dirname(outPath), { recursive: true });
  const run = spawnSync("node", [resolve(here, "screen-snapshot.mjs"), rawPath, outPath], {
    cwd: here,
    encoding: "utf8",
  });
  if (run.status === 0 && run.error === undefined && existsSync(outPath)) {
    written += 1;
  } else {
    failed += 1;
    failures.push({
      rawPath,
      status: run.status,
      signal: run.signal,
      error: run.error?.message,
      stderr: (run.stderr || run.stdout || "").slice(-500),
    });
  }
}

const output = {
  ok: failed === 0,
  runsDir,
  rawFiles: rawFiles.length,
  selected: selected.length,
  written,
  skipped,
  failed,
  failures: failures.slice(0, 10),
};
console.log(JSON.stringify(output, null, 2));
process.exit(output.ok ? 0 : 1);
