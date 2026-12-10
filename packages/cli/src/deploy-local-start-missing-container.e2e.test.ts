// A local deployment whose live container was removed by hand (docker rm): status says "but its container is missing; redeploy
// with: ...", and start says the same thing, with the same paste-ready commands, before it names any stop it would clear. It does not
// take the missing container for a copied record. Exit code as documented: 3, managed or unmanaged (a start that needs --yes exits 2).
//
// Evidence class: the REAL built CLI (node dist/index.js) against a FAKE docker at the process boundary (OMEGA_DOCKER_BIN), which
// holds no container at all: every inspect answers "No such container". No real Docker, no network.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const NAME = "gonebox", PREFIX = "omega-deploy";
const LABEL = { managed: "org.omega.deploy.managed", prefix: "org.omega.deploy.prefix", name: "org.omega.deploy.name", owner: "org.omega.deploy.owner",
  revision: "org.omega.deploy.revision" } as const;
const CREDENTIAL = `revision-control-${"c".repeat(43)}`;
const hex = (seed: string) => createHash("sha256").update(seed).digest("hex");

interface Invocation { readonly argv: readonly string[] }
type Labels = Record<string, string>;
interface HostContainer { readonly id: string; readonly labels: Labels }

const roots: string[] = [];
const fresh = (label: string): string => { const dir = realpathSync(mkdtempSync(path.join(tmpdir(), `omega-gonebox-${label}-`))); roots.push(dir); return dir; };
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const RUNTIME = { deploymentId: NAME, revision: 1, runtimeId: "runtime-one", incarnation: "boot-one" };
const RECEIPT = { runtime: RUNTIME, phase: "active", operationId: `bootstrap-${RUNTIME.incarnation}`, committedAdmissionGeneration: 3 };

/** The managed record a cloned repository would carry: revision 1 live, its managed boot `containerId`, plus its control credential. */
function plantRecord(project: string, containerId: string, stopped: object | null, managed = true): string {
  const directory = path.join(project, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const record = { schema: "omega-local-deployment/1", name: NAME, prefix: PREFIX, port: 18772, volume: `${PREFIX}-${NAME}-data`, studio: false, current: 1,
    stopped,
    revisions: [{ revision: 1, image: `${PREFIX}-${NAME}:r1`, container: `${PREFIX}-${NAME}-r1`, createdAt: "2026-01-01T00:00:00.000Z", status: "live",
      bundleSha256: "a".repeat(64), contentSha256: "b".repeat(64) }],
    ...(managed ? { managed: { containerId, controlUrl: "http://127.0.0.1:8793", receipt: RECEIPT } } : {}) };
  writeFileSync(path.join(directory, "deployment.json"), `${JSON.stringify(record, null, 2)}\n`);
  writeFileSync(path.join(directory, "control-r1.credential"), CREDENTIAL, { mode: 0o600 });
  return path.join(directory, "deployment.json");
}

/** A fake docker: logs argv, answers identity inspects from `containers`, and the control client's exec (state, stop, resume) from any. */
function fakeDocker(containers: readonly HostContainer[]): { readonly binary: string; readonly log: string } {
  const dir = fresh("docker"), log = path.join(dir, "docker.log"), binary = path.join(dir, "docker");
  writeFileSync(binary, `#!${process.execPath}
const fs = require("node:fs");
const config = ${JSON.stringify({ log, containers, receipt: RECEIPT })};
const argv = process.argv.slice(2);
fs.appendFileSync(config.log, JSON.stringify({ argv }) + "\\n");
const found = (ref) => config.containers.find((item) => item.id === ref);
if (argv[0] === "container" && argv[1] === "inspect") {
  const item = found(argv[argv.length - 1]);
  if (item === undefined) { process.stderr.write("Error: No such container: " + argv[argv.length - 1] + "\\n"); process.exit(1); }
  process.stdout.write(JSON.stringify({ id: item.id, labels: item.labels }) + "\\n");
  process.exit(0);
}
if (argv[0] === "exec") {
  // Like a real host, the control endpoint answers in any container this fake knows: only the CLI's own check keeps it out of one.
  const verb = argv[argv.length - 2];
  let input = "";
  try { input = fs.readFileSync(0, "utf8"); } catch {}
  if (verb === "state") process.stdout.write(JSON.stringify({ status: 200, body: config.receipt }));
  else process.stdout.write(JSON.stringify({ status: 200, body: { stopped: verb === "stop" ? { at: "2026-11-16T00:00:00.000Z", by: "omega deploy", cancelInFlight: false } : null } }));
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

const OWN_STOP = { at: "2026-11-16T00:00:00.000Z", by: "omega deploy", cancelInFlight: false };
const EMERGENCY = { at: "2026-11-16T00:00:00.000Z", by: "token", reason: "incident", cancelInFlight: true };
const REDEPLOY = `omega deploy --local-docker --name ${NAME}`, START = `omega deploy start --local-docker --name ${NAME}`;
const changing = (calls: readonly Invocation[]) => calls.filter(({ argv }) => ["exec", "stop", "start", "kill", "rm", "restart", "pause", "run", "create"].includes(argv[0]!));

const suite = existsSync(CLI) ? describe : describe.skip;
suite("a live container removed by hand: start and status give the same redeploy path", () => {
  let project: string, home: string;
  beforeEach(() => { project = fresh("project"); home = fresh("home"); });

  it("a managed start exits 3 with the missing container and status's commands, and names no stop first", async () => {
    const file = plantRecord(project, hex("removed-by-hand"), OWN_STOP), before = readFileSync(file, "utf8");
    const docker = fakeDocker([]);
    const result = await runCli(["start"], project, home, docker.binary);
    expect(result.code, result.text).toBe(3);
    // The managed boot's own stop cannot be read with its container gone, so the printed start says it asks for --yes (status's startNeedsYes).
    expect(result.stderr.trim()).toBe(`Cannot start ${NAME}: the container for revision 1 is missing; nothing changed and the stop is still in place. Redeploy with: ${REDEPLOY} (it comes back stopped; then start it with: ${START}, which asks for --yes to clear this stop)`);
    expect(result.text).not.toContain("start clears that stop");
    expect(result.text).not.toContain("copied from elsewhere");
    expect(result.stdout).toBe("");
    expect(changing(readLog(docker.log))).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(before);
  }, 30_000);

  it("start's redeploy and start commands are the ones status prints for the same deployment", async () => {
    plantRecord(project, hex("removed-by-hand"), OWN_STOP);
    const docker = fakeDocker([]);
    const status = await runCli(["status"], project, home, docker.binary), start = await runCli(["start"], project, home, docker.binary);
    const commands = (line: string) => /[Rr]edeploy with: (.+?) \(it comes back stopped; then start it with: (.+?)\)$/u.exec(line)?.slice(1);
    const headline = status.stdout.split("\n")[0] ?? "";
    expect(headline, status.text).toContain("but its container is missing");
    // Managed: the missing boot's own stop cannot be read, so both say the start asks for --yes (status's --json startNeedsYes).
    expect(commands(headline)).toEqual([REDEPLOY, `${START}, which asks for --yes to clear this stop`]);
    expect(commands(start.stderr.trim())).toEqual(commands(headline));
  }, 30_000);

  it("an emergency stop's start, confirmed with --yes, points at a start without --yes that says start asks for it", async () => {
    plantRecord(project, hex("removed-by-hand"), EMERGENCY);
    const docker = fakeDocker([]);
    const result = await runCli(["start", "--yes"], project, home, docker.binary);
    expect(result.code, result.text).toBe(3);
    expect(result.stderr.trim()).toBe(`Cannot start ${NAME}: the container for revision 1 is missing; nothing changed and the stop is still in place. Redeploy with: ${REDEPLOY} (it comes back stopped; then start it with: ${START}, which asks for --yes to clear this stop)`);
    const status = await runCli(["status"], project, home, docker.binary);
    expect(status.stdout.split("\n")[0]).toContain(`then start it with: ${START}, which asks for --yes to clear this stop)`);
  }, 30_000);

  it("an unmanaged start exits 3 too, with the same missing-container advice", async () => {
    const file = plantRecord(project, hex("removed-by-hand"), OWN_STOP, false), before = readFileSync(file, "utf8");
    const docker = fakeDocker([]);
    const result = await runCli(["start"], project, home, docker.binary);
    expect(result.code, result.text).toBe(3);
    expect(result.stderr.trim()).toBe(`Cannot start ${NAME}: the container for revision 1 is missing; nothing changed and the stop is still in place. Redeploy with: ${REDEPLOY} (it comes back stopped; then start it with: ${START})`);
    expect(changing(readLog(docker.log))).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(before);
  }, 30_000);
});
