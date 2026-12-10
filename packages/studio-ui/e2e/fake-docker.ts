// A fake docker for the e2e specs that start the built omega serve over local deployment records: a node script omega serve runs
// as OMEGA_DOCKER_BIN. It answers only `docker container inspect` (the container read omega serve makes for a live record),
// by the inspected container's name, and logs each call's argv. Any other call exits 2. No real Docker is run.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/** What the fake answers for one container: running or another State.Status (exit 0), gone (no such container, exit 1), or dark (the daemon does not answer, exit 1). */
export type FakeContainer = "running" | "exited" | "gone" | "dark";

export interface FakeDocker {
  /** The script to pass as OMEGA_DOCKER_BIN. */
  readonly binary: string;
  /** Each call's argv, oldest first. */
  readonly calls: () => string[][];
}

/**
 * Writes the fake into `dir`. `containers` names what it answers per container name; a container it does not name answers
 * `fallback` (default running, so a spec whose records are live keeps them live).
 */
export function fakeDocker(dir: string, containers: Readonly<Record<string, FakeContainer>> = {}, fallback: FakeContainer = "running"): FakeDocker {
  const binary = path.join(dir, "fake-docker.cjs"), log = path.join(dir, "fake-docker.log");
  writeFileSync(binary, `#!${process.execPath}
const fs = require("node:fs");
const config = ${JSON.stringify({ log, containers, fallback })};
const argv = process.argv.slice(2);
fs.appendFileSync(config.log, JSON.stringify(argv) + "\\n");
if (argv[0] !== "container" || argv[1] !== "inspect") { process.stderr.write("unexpected docker call\\n"); process.exit(2); }
const ref = argv[argv.length - 1];
const answer = Object.hasOwn(config.containers, ref) ? config.containers[ref] : config.fallback;
if (answer === "gone") { process.stderr.write("Error: No such container: " + ref + "\\n"); process.exit(1); }
if (answer === "dark") { process.stderr.write("Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\\n"); process.exit(1); }
process.stdout.write(answer + "\\n");
process.exit(0);
`, { mode: 0o755 });
  return {
    binary,
    calls: () => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as string[]) : []
  };
}
