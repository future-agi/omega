// The LangGraph row of `omega doctor`: shown only when the project's Python has a LangGraph release Omega was not tested with.
// The table is the Python bridge's own, read by the python3 on PATH. A project's .venv is only read: its package metadata, never
// its programs, so a folder that somebody else made runs nothing here.
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "../own-programs.js";
import type { DoctorCheckResult } from "./checks.js";

export const DOCTOR_LANGGRAPH_ID = "langgraph-packages";

const READ =
  "import importlib.util, json, sys\n" +
  "spec = importlib.util.spec_from_file_location('versions', sys.argv[1])\n" +
  "table = importlib.util.module_from_spec(spec)\n" +
  "spec.loader.exec_module(table)\n" +
  "print(json.dumps({'untested': table.untested(sys.argv[2:] or None), 'install': table.newest_tested()}))";

interface UntestedLangGraph {
  /** What is installed outside the tested releases: "langgraph 1.4.0", or "no langgraph-checkpoint-sqlite". */
  readonly untested: readonly string[];
  /** The newest tested release of each package, as pip requirements. */
  readonly install: readonly string[];
}

/** The site-packages folders of the project's own environment, .venv or the active one in it, such as venv or .pixi/envs/default; undefined without one. */
function venvPackages(root: string, env: NodeJS.ProcessEnv): string[] | undefined {
  const active = [env.VIRTUAL_ENV, env.CONDA_PREFIX].filter((one) =>
    one?.startsWith(root + path.sep),
  );
  const venv = [path.join(root, ".venv"), ...active].find(
    (one) => one !== undefined && existsSync(one),
  );
  if (venv === undefined) return undefined;
  let versions: string[] = [];
  try {
    versions = readdirSync(path.join(venv, "lib")).filter((name) => name.startsWith("python"));
  } catch {
    /* Windows has no such folder. */
  }
  return [
    ...versions.map((name) => path.join(venv, "lib", name, "site-packages")),
    path.join(venv, "Lib", "site-packages"),
  ].filter((folder) => existsSync(folder));
}

/**
 * The LangGraph packages of the Python that would run this project's graphs (its .venv, else python3), when one of them is
 * not a tested release. Undefined when all are, when LangGraph is not installed, and when it cannot be read.
 */
function readUntestedLangGraph(
  root: string,
  table: string,
  env: NodeJS.ProcessEnv,
): UntestedLangGraph | undefined {
  const configured = existsSync(path.join(root, "langgraph.json")),
    packages = venvPackages(root, env);
  if (packages === undefined ? !configured : packages.length === 0) return undefined;
  // Started in the bridge's folder: a relative entry on PATH must not name a program of the project.
  const read = spawnSync("python3", ["-I", "-B", "-c", READ, table, ...(packages ?? [])], {
    cwd: path.dirname(table),
    env,
    encoding: "utf8",
    timeout: 5_000,
    maxBuffer: 65_536,
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
  if (read.status !== 0) return undefined;
  let said: { untested?: unknown; install?: unknown };
  try {
    said = JSON.parse(read.stdout) as typeof said;
  } catch {
    return undefined;
  }
  const texts = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((item) => typeof item === "string");
  if (!texts(said.untested) || !texts(said.install) || said.untested.includes("no langgraph"))
    return undefined;
  // Without the SQLite package no graph runs; a .venv without a langgraph.json may belong to a project that Omega does not run.
  const untested = configured
    ? said.untested
    : said.untested.filter((item) => !item.startsWith("no "));
  // A version comes from a file of the project: only what a version can hold is shown.
  const shown = untested.map((item) =>
    /^[a-z -]+(?: [0-9A-Za-z.+!-]{1,40})?$/.test(item)
      ? item
      : `${item.split(" ")[0]!} of an unreadable version`,
  );
  return shown.length === 0 ? undefined : { untested: shown, install: said.install };
}

export async function checkLangGraphPackages(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
): Promise<DoctorCheckResult | undefined> {
  if (!["langgraph.json", ".venv"].some((name) => existsSync(path.join(workspaceRoot, name))))
    return undefined;
  const { langGraphVersionTable } = await import("@omega/studio");
  let found: UntestedLangGraph | undefined;
  try {
    const table = langGraphVersionTable();
    found = table === undefined ? undefined : readUntestedLangGraph(workspaceRoot, table, env);
  } catch {
    return undefined;
  }
  if (found === undefined) return undefined;
  const install = `pip install ${found.install.join(" ")}`;
  const missing = found.untested.includes("no langgraph-checkpoint-sqlite");
  return {
    id: DOCTOR_LANGGRAPH_ID,
    group: "project",
    label: "LangGraph packages",
    status: "warn",
    measured: missing
      ? "langgraph-checkpoint-sqlite is not installed in the agent's Python, so every run of a graph fails"
      : `${found.untested.join(", ")}: not tested with this Omega; a LangGraph client may not get the question when a graph pauses, nor a thread's state and history. omega dev and omega serve try it and say so when they start`,
    expected: `the agent's Python has releases Omega was tested with: ${install}`,
    fixHint: install,
  };
}
