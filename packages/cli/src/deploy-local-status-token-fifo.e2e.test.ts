// Status reads the deployment's token file (to mask it in the stop fields it prints) only as a regular file of at most 4096 bytes,
// after an lstat. A FIFO planted as the token file is not opened, so status answers at once instead of waiting on it forever.
//
// Evidence class: the REAL built CLI (node dist/index.js) against a FAKE docker at the process boundary (OMEGA_DOCKER_BIN), which
// holds no container at all. No real Docker, no network.
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const NAME = "gonebox", PREFIX = "omega-deploy";
const LABEL = { managed: "org.omega.deploy.managed", prefix: "org.omega.deploy.prefix", name: "org.omega.deploy.name", owner: "org.omega.deploy.owner",
  revision: "org.omega.deploy.revision" } as const;
const CREDENTIAL = `revision-control-${"c".repeat(43)}`;
const hex = (seed: string) => createHash("sha256").update(seed).digest("hex");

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

interface Result { readonly code: number | null; readonly stdout: string; readonly stderr: string; readonly text: string }
function runCli(args: readonly string[], cwd: string, home: string, docker: string): Promise<Result> {
  const env = { PATH: process.env.PATH ?? "", HOME: home, OMEGA_HOME: path.join(home, ".omega"), OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", OMEGA_DOCKER_BIN: docker };
  return new Promise((done) => {
    execFile(process.execPath, [CLI, "deploy", ...args, "--local-docker", "--name", NAME], { cwd, env, encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL" },
      (error, stdout, stderr) => done({ code: error === null ? 0 : typeof error.code === "number" ? error.code : null, stdout, stderr, text: `${stdout}\n${stderr}` }));
  });
}

const OWN_STOP = { at: "2026-11-16T00:00:00.000Z", by: "omega deploy", cancelInFlight: false };

const suite = existsSync(CLI) && process.platform !== "win32" ? describe : describe.skip;

suite("a FIFO planted as the deployment's token file", () => {
  it("status does not open it: it prints its headline and exits", async () => {
    const project = fresh("project"), home = fresh("home");
    plantRecord(project, hex("removed-by-hand"), OWN_STOP);
    const token = path.join(project, ".omega", "deploy", "local", NAME, "token");
    expect(spawnSync("mkfifo", [token]).status).toBe(0);
    const result = await runCli(["status"], project, home, fakeDocker([]).binary);
    expect(result.code, `status was killed after 20 s: ${result.text}`).not.toBeNull();
    expect(result.stdout.split("\n")[0]).toContain("but its container is missing");
  }, 30_000);
});
