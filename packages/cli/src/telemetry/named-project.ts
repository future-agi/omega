/**
 * @module telemetry/named-project
 *
 * The project a command names on its command line. Its `"telemetry": false` counts, wherever the command was started.
 */
import { statSync } from "node:fs";
import path from "node:path";
import { projectTurnsTelemetryOff } from "./config.js";

function lastValue(args: readonly string[], flags: readonly string[]): string | undefined {
  let found: string | undefined;
  for (const [index, arg] of args.entries()) {
    const flag = flags.find((name) => arg === name || arg.startsWith(`${name}=`));
    if (flag !== undefined) found = arg === flag ? args[index + 1] : arg.slice(flag.length + 1);
  }
  return found;
}

/** The folder behind `--workspace`, or behind `--project` of a command that starts a server for a project. */
export function namedProject(args: readonly string[], startsServer: boolean): string | undefined {
  const named = startsServer
    ? lastValue(args, ["--project", "-p"])
    : lastValue(args, ["--workspace"]);
  if (named === undefined || named.length === 0) return undefined;
  // `--project` takes the project's own file (omega.studio.json) too.
  return startsServer && isFile(named) ? path.dirname(named) : named;
}

function isFile(named: string): boolean {
  try {
    return statSync(named).isFile();
  } catch {
    return false;
  }
}

/**
 * The server's own senders look only in the folder the process runs in. When the project behind `--project` turns
 * telemetry off, say so to them, and to the project's worker, for the life of this process: also when the person's own
 * switch is off now, because that one can be turned on while the server runs.
 */
export function passOnNamedProject(named: string | undefined, env: NodeJS.ProcessEnv): void {
  if (named !== undefined && projectTurnsTelemetryOff(named)) env["OMEGA_TELEMETRY"] = "0";
}
