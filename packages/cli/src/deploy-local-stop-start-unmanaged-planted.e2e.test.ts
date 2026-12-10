// End to end, through the real built CLI (node dist/index.js): a planted local deployment record that simply OMITS "managed" is
// served by the unmanaged fallback, which `docker stop`s / `docker start`s the container its live entry names. Every container of a
// deployment carries the owner, name and prefix labels (each revision's boot, managed or not; the Postgres run-store container; the
// front), so those alone must not be enough: the record naming this deployment's own MANAGED boot (whose stop belongs to the fenced
// control path), its Postgres container or another revision's boot is refused with exit 2, the managed path's proof refusal, and
// nothing is stopped or started. A container Docker does not hold stays the plain refusal (exit 1).
//
// Evidence class: a REAL CLI process against a FAKE docker, faked at the process boundary only (OMEGA_DOCKER_BIN points at a node
// script that logs each invocation and answers from a script), as deploy-local-stop-start-planted.e2e.test.ts does. No real Docker.
// The CONTROL case plants the same record naming the deployment's genuine unmanaged boot and shows the fake suffices for exit 0.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const NAME = "plantedunmanaged", PREFIX = "omega-deploy";
const LABEL = { managed: "org.omega.deploy.managed", prefix: "org.omega.deploy.prefix", name: "org.omega.deploy.name", owner: "org.omega.deploy.owner",
  revision: "org.omega.deploy.revision" } as const;
const hex = (seed: string) => createHash("sha256").update(seed).digest("hex");

interface Invocation { readonly argv: readonly string[] }
type Labels = Record<string, string>;
interface HostContainer { readonly name: string; readonly id: string; readonly labels: Labels; readonly cmd: readonly string[] | null }

const roots: string[] = [];
const fresh = (label: string): string => { const dir = realpathSync(mkdtempSync(path.join(tmpdir(), `omega-plantedunmanaged-${label}-`))); roots.push(dir); return dir; };
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** The unmanaged record a cloned repository would carry: no "managed" field, revision 2 live and naming `container`. */
function plantRecord(project: string, container: string, port: number): string {
  const directory = path.join(project, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const record = { schema: "omega-local-deployment/1", name: NAME, prefix: PREFIX, port, volume: `${PREFIX}-${NAME}-data`, studio: false, current: 2, stopped: null,
    revisions: [1, 2].map((revision) => ({ revision, image: `${PREFIX}-${NAME}:r${revision}`, container: revision === 2 ? container : `${PREFIX}-${NAME}-r1`,
      createdAt: "2026-01-01T00:00:00.000Z", status: revision === 2 ? "live" : "replaced", bundleSha256: String(revision).repeat(64), contentSha256: "b".repeat(64) })) };
  writeFileSync(path.join(directory, "deployment.json"), `${JSON.stringify(record, null, 2)}\n`);
  return path.join(directory, "deployment.json");
}

/** A fake docker: logs argv and answers inspects by container name from `containers` (id, labels and command); anything else succeeds. */
function fakeDocker(containers: readonly HostContainer[]): { readonly binary: string; readonly log: string } {
  const dir = fresh("docker"), log = path.join(dir, "docker.log"), binary = path.join(dir, "docker");
  writeFileSync(binary, `#!${process.execPath}
const fs = require("node:fs");
const config = ${JSON.stringify({ log, containers })};
const argv = process.argv.slice(2);
fs.appendFileSync(config.log, JSON.stringify({ argv }) + "\\n");
if (argv[0] === "container" && argv[1] === "inspect") {
  const ref = argv[argv.length - 1];
  const item = config.containers.find((entry) => entry.name === ref || entry.id === ref);
  if (item === undefined) { process.stderr.write("Error: No such container: " + ref + "\\n"); process.exit(1); }
  process.stdout.write(JSON.stringify({ id: item.id, labels: item.labels, cmd: item.cmd }) + "\\n");
  process.exit(0);
}
process.exit(0);
`, { mode: 0o755 });
  return { binary, log };
}

function readLog(log: string): Invocation[] {
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Invocation) : [];
}

interface Result { readonly code: number | null; readonly stdout: string; readonly stderr: string; readonly text: string }
function runCli(args: readonly string[], cwd: string, home: string, docker: string): Promise<Result> {
  const env = { PATH: process.env.PATH ?? "", HOME: home, OMEGA_HOME: path.join(home, ".omega"), OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", OMEGA_DOCKER_BIN: docker };
  return new Promise((done) => {
    execFile(process.execPath, [CLI, "deploy", ...args, "--local-docker", "--name", NAME], { cwd, env, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" },
      (error, stdout, stderr) => done({ code: error === null ? 0 : typeof error.code === "number" ? error.code : null, stdout, stderr, text: `${stdout}\n${stderr}` }));
  });
}

const VERBS = [["stop", ["stop", "--yes"]], ["start", ["start"]]] as const;
const changing = (calls: readonly Invocation[]) => calls.filter(({ argv }) => ["exec", "stop", "start", "kill", "rm", "restart", "pause", "run", "create"].includes(argv[0]!));
const SERVE = ["omega", "serve", "--host", "0.0.0.0"];

const suite = existsSync(CLI) ? describe : describe.skip;
const title = existsSync(CLI) ? "a planted record omitting managed, through the real CLI (stop and start)"
  : `a planted record omitting managed, through the real CLI (stop and start): SKIPPED, ${CLI} is missing (build it: pnpm --filter @omega/cli build)`;

suite(title, () => {
  let project: string, home: string, owner: string;
  beforeEach(() => { project = fresh("project"); home = fresh("home"); owner = createHash("sha256").update(realpathSync(project)).digest("hex"); });
  const labels = (overrides: Labels = {}): Labels => ({ [LABEL.managed]: "local-docker", [LABEL.prefix]: PREFIX, [LABEL.name]: NAME, [LABEL.owner]: owner, ...overrides });

  const PLANTED: ReadonlyArray<readonly [string, () => HostContainer]> = [
    ["this deployment's managed boot of the live revision", () => ({ name: `${PREFIX}-${NAME}-r2`, id: hex("managed-boot"), labels: labels({ [LABEL.revision]: "2" }),
      cmd: [...SERVE, "--revision-mode", "bootstrap", "--revision-control-port", "8788", "--revision-admission-generation", "3"] })],
    ["this deployment's Postgres run-store container", () => ({ name: `${PREFIX}-${NAME}-pg`, id: hex("postgres"), labels: labels(), cmd: ["postgres"] })],
    ["another revision's boot of this deployment", () => ({ name: `${PREFIX}-${NAME}-r1`, id: hex("revision-one"), labels: labels({ [LABEL.revision]: "1" }), cmd: SERVE })]];

  describe.each(VERBS)("RED: %s", (_verb, args) => {
    it.each(PLANTED)("refuses a record naming %s: exit 2, fixed text, nothing stopped or started", async (_label, make) => {
      const victim = make();
      const file = plantRecord(project, victim.name, 18773), before = readFileSync(file, "utf8");
      const docker = fakeDocker([victim]);
      const result = await runCli(args, project, home, docker.binary);
      expect(result.code, result.text).toBe(2);
      expect(result.stderr).toMatch(/cannot be verified as this deployment's/);
      expect(result.text).not.toContain(victim.id.slice(0, 12));
      expect(changing(readLog(docker.log))).toEqual([]);
      expect(readFileSync(file, "utf8")).toBe(before);
    }, 90_000);
  });

  it("a record naming a container Docker does not hold exits 3 (its container is missing) and changes nothing", async () => {
    plantRecord(project, `${PREFIX}-${NAME}-r2`, 18773);
    const docker = fakeDocker([]);
    const result = await runCli(["stop", "--yes"], project, home, docker.binary);
    expect(result.code, result.text).toBe(3);
    expect(changing(readLog(docker.log))).toEqual([]);
  }, 90_000);

  it("CONTROL: stop with the record naming the deployment's genuine unmanaged boot runs docker stop by its id and exits 0", async () => {
    const boot = { name: `${PREFIX}-${NAME}-r2`, id: hex("unmanaged-boot"), labels: labels({ [LABEL.revision]: "2" }), cmd: SERVE };
    plantRecord(project, boot.name, 18773);
    const docker = fakeDocker([boot]);
    const result = await runCli(["stop", "--yes"], project, home, docker.binary);
    expect(result.code, result.text).toBe(0);
    expect(changing(readLog(docker.log)).map(({ argv }) => [argv[0], argv.at(-1)])).toEqual([["stop", boot.id]]);
  }, 90_000);
});
