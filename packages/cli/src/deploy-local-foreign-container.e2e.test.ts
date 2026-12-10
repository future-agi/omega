// End to end, through the real built CLI (node dist/index.js): a local deployment's record lives in the project
// (.omega/deploy/local/<name>/deployment.json), so a cloned repository can carry one this machine never wrote. Its live entry can name
// ANY container, for example "my-postgres", a database the user started by hand that has nothing to do with Omega. A plain deploy
// (omega deploy --local-docker) replaces the live revision: it stops it, and once the new revision is live it removes it with
// `docker rm --force`. It must do neither to a container the record merely names: the record-named live container is checked the way a
// rollback checks its target (this deployment's prefix and name labels and this project's owner label) BEFORE anything is stopped,
// removed, built, created or started, and a container that fails the check is refused (exit 2), with fixed text that names the live
// revision by number, says it keeps serving, and never prints the recorded container name.
//
// Evidence class: a REAL CLI process against a FAKE docker, faked at the process boundary only (OMEGA_DOCKER_BIN points at a node script
// that logs each invocation and answers from a small state file). No real Docker, no network. The fake host holds "my-postgres", running,
// with no Omega labels at all (or with a foreign project's Omega labels), and an Omega serve runtime image; everything else a deploy asks
// for is answered as an empty host would (builds succeed and are remembered, so an unfixed deploy gets as far as stopping the container).
//
// The record is planted unsigned (a clone's) and, separately, signed with the key the child CLI uses (a record this machine's key
// verifies): a MAC covers names and settings, not which container Docker holds under a name, so neither may stop a foreign container.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const SENTINEL = "sentinel-foreign-0001";
const NAME = "foreignlive", PREFIX = "omega-deploy", NAME_VAR = "PLANTED_CLOUD_KEY";
// The planted live container: a database the user runs, named in the record as revision 2's container.
const FOREIGN = "my-postgres";
const FOREIGN_ID = "f".repeat(64);
const RUNTIME_IMAGE = "omega-serve-runtime:local";
const LABEL = { managed: "org.omega.deploy.managed", prefix: "org.omega.deploy.prefix", name: "org.omega.deploy.name", owner: "org.omega.deploy.owner",
  revision: "org.omega.deploy.revision" } as const;
// Docker verbs that change the host: none may run before the refusal (and none may ever touch the foreign container).
const MUTATING = new Set(["run", "build", "create", "stop", "rm", "kill", "start", "restart", "rename", "update", "pause", "exec", "tag", "prune", "commit", "cp"]);

interface Invocation { readonly argv: readonly string[]; readonly env: Readonly<Record<string, string>>; readonly envFiles: Readonly<Record<string, string | null>> }
interface Entry {
  readonly revision: number; readonly image: string; readonly container: string; readonly createdAt: string; readonly status: "live" | "replaced";
  readonly bundleSha256: string; readonly contentSha256: string; readonly environment: { readonly env: Record<string, string>; readonly secrets: readonly string[] };
  readonly secretsMac?: string;
}

const roots: string[] = [];
const fresh = (label: string): string => { const dir = realpathSync(mkdtempSync(path.join(tmpdir(), `omega-foreign-${label}-`))); roots.push(dir); return dir; };
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A fresh 32-byte key, as OMEGA_LOCAL_DEPLOY_KEY takes it (base64). Never printed. */
const newKey = (): string => randomBytes(32).toString("base64");

/** Revision 1 (replaced) and the live revision 2, whose container is the foreign one. Names only, never a value. */
function entries(): Entry[] {
  const entry = (n: number, status: Entry["status"], container: string): Entry => ({ revision: n, image: `${PREFIX}-${NAME}:r${n}`, container,
    createdAt: `2026-01-0${n}T00:00:00.000Z`, status, bundleSha256: "a".repeat(64), contentSha256: "b".repeat(64),
    environment: { env: { A: "0" }, secrets: [NAME_VAR] } });
  return [entry(1, "replaced", `${PREFIX}-${NAME}-r1`), entry(2, "live", FOREIGN)];
}

/** Signs an entry the way a genuine deploy on this machine does (withSecretsMac under `key`), when the build has it. */
async function signed(item: Entry, project: string, key: string): Promise<Entry> {
  const server = await import("@omega/agent-server") as Record<string, unknown>;
  const sign = server.withSecretsMac as undefined | ((entry: Entry, projectRoot: string, name: string, warn: undefined, env: Record<string, string>) => Entry);
  return typeof sign === "function" ? sign(item, project, NAME, undefined, { OMEGA_LOCAL_DEPLOY_KEY: key }) : item;
}

async function plantRecord(project: string, key: string | undefined): Promise<string> {
  const directory = path.join(project, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true });
  const revisions = key === undefined ? entries() : await Promise.all(entries().map((item) => signed(item, project, key)));
  writeFileSync(path.join(directory, "deployment.json"), `${JSON.stringify({ schema: "omega-local-deployment/1", name: NAME, prefix: PREFIX, port: 18773,
    volume: `${PREFIX}-${NAME}-data`, studio: false, current: 2, revisions }, null, 2)}\n`);
  return directory;
}

type Foreign = "unlabelled" | "other-project";

/**
 * A fake docker: a node script that logs argv, environment and any --env-file content, and answers from a state file. The host holds
 * "my-postgres" (running; no labels, or a different project's Omega labels) and the Omega serve runtime image. A build is remembered with
 * the labels its Dockerfile gives the image, so an image inspection after it answers as Docker would; every other question is answered as an
 * empty host answers it, and every other change succeeds silently (stop, rm, run), so the log shows exactly what the deploy did.
 */
function fakeDocker(foreign: Foreign): { readonly binary: string; readonly log: string } {
  const dir = fresh("docker"), log = path.join(dir, "docker.log"), binary = path.join(dir, "docker"), state = path.join(dir, "state.json");
  const labels = foreign === "unlabelled" ? { "org.opencontainers.image.title": "postgres" }
    : { [LABEL.managed]: "local-docker", [LABEL.prefix]: PREFIX, [LABEL.name]: NAME, [LABEL.revision]: "2",
      [LABEL.owner]: createHash("sha256").update("/somewhere/else/entirely").digest("hex") };
  writeFileSync(state, JSON.stringify({ images: {}, volumes: {}, running: true }));
  const config = { log, state, foreign: FOREIGN, foreignId: FOREIGN_ID, labels, runtime: RUNTIME_IMAGE,
    sbom: { format: "omega-sbom/1", node: "22.23.3", runtime: [{ name: "@omega/cli", version: "0.0.1", license: null }], project: [] } };
  writeFileSync(binary, `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const config = ${JSON.stringify(config)};
const argv = process.argv.slice(2), envFiles = {};
argv.forEach((word, index) => {
  const file = word === "--env-file" ? argv[index + 1] : word.startsWith("--env-file=") ? word.slice(11) : undefined;
  if (file !== undefined) { try { envFiles[file] = fs.readFileSync(file, "utf8"); } catch { envFiles[file] = null; } }
});
fs.appendFileSync(config.log, JSON.stringify({ argv, env: process.env, envFiles }) + "\\n");
const state = JSON.parse(fs.readFileSync(config.state, "utf8"));
const save = () => fs.writeFileSync(config.state, JSON.stringify(state));
const out = (text) => { process.stdout.write(text + "\\n"); process.exit(0); };
const fail = (text) => { process.stderr.write(text + "\\n"); process.exit(1); };
const [kind, verb] = argv;
const last = argv[argv.length - 1], format = argv.indexOf("--format") >= 0 ? argv[argv.indexOf("--format") + 1] : "";
const imageId = (tag) => "sha256:" + require("node:crypto").createHash("sha256").update(tag).digest("hex");
if (kind === "container" && verb === "inspect") {
  if (last !== config.foreign && last !== config.foreignId) fail("Error: No such container: " + last);
  const running = state.running;
  if (format.includes(".Id")) out(JSON.stringify({ id: config.foreignId, labels: config.labels, image: "sha256:" + "9".repeat(64), state: running ? "running" : "exited" }));
  if (format === "{{json .State}}") out(JSON.stringify({ Running: running, Status: running ? "running" : "exited", ExitCode: 0, FinishedAt: "0001-01-01T00:00:00Z" }));
  if (format.includes("Labels")) out(JSON.stringify(config.labels));
  if (format.includes(".State.Status")) out(running ? "running" : "exited");
  if (format.includes("RestartCount")) out(running + " 0");
  if (format === "{{json .Config.Env}}") out(JSON.stringify(["POSTGRES_DB=app"]));
  out(String(running));
}
if (kind === "image" && verb === "inspect") {
  if (last === config.runtime) out(JSON.stringify([{ Id: "sha256:" + "7".repeat(64), Config: { Labels: { "org.omega.runtime": "serve", "org.omega.runtime.contract": "7" }, Env: ["NODE_VERSION=22.23.3"] } }]));
  const tag = Object.keys(state.images).find((item) => item === last || imageId(item) === last);
  if (tag === undefined) fail("Error: No such image: " + last);
  const labels = state.images[tag];
  if (format === "{{json .Config.Labels}}") out(JSON.stringify(labels));
  if (format === "{{json .Config.Env}}") out(JSON.stringify(["PATH=/usr/local/bin:/usr/bin:/bin", "NODE_VERSION=22.23.3"]));
  if (format.includes('"labels"')) out(JSON.stringify({ id: imageId(tag), labels, tags: [tag] }));
  out(JSON.stringify([{ Id: imageId(tag), Config: { Labels: labels, Env: ["NODE_VERSION=22.23.3"] } }]));
}
if (kind === "build") {
  const tag = argv[argv.indexOf("--tag") + 1];
  let labels = {};
  try {
    const line = fs.readFileSync(path.join(last, "Dockerfile"), "utf8").split("\\n").find((item) => item.startsWith("LABEL ")) || "";
    labels = Object.fromEntries([...line.matchAll(/([a-z0-9.-]+)=("(?:[^"\\\\]|\\\\.)*")/g)].map((match) => [match[1], JSON.parse(match[2])]));
  } catch {}
  state.images[tag] = labels; save(); out("");
}
if (kind === "volume" && verb === "create") {
  const name = last, labels = {};
  argv.forEach((word, index) => { if (word === "--label") { const text = argv[index + 1], at = text.indexOf("="); labels[text.slice(0, at)] = text.slice(at + 1); } });
  if (!state.volumes[name]) state.volumes[name] = { labels, createdAt: "2026-11-25T00:00:00Z" };
  save(); out(name);
}
if (kind === "volume" && verb === "inspect") {
  const volume = state.volumes[last];
  if (!volume) fail("Error: No such volume: " + last);
  if (format.includes(".CreatedAt")) out(JSON.stringify({ createdAt: volume.createdAt, labels: volume.labels }));
  out(JSON.stringify(volume.labels));
}
if (kind === "volume" && verb === "ls") {
  const filter = argv.find((word) => word.startsWith("name="));
  out(Object.keys(state.volumes).filter((name) => filter === undefined || name.includes(filter.slice(5))).join("\\n"));
}
if (kind === "network" && verb === "inspect") fail("Error: No such network: " + last);
if (kind === "info") out("8\\t16777216000");
if (kind === "run" && argv.includes("--rm") && argv.includes("cat")) out(JSON.stringify(config.sbom));
if ((kind === "stop" || kind === "kill") && (last === config.foreign || last === config.foreignId)) { state.running = false; save(); }
// Starting it again (an unfixed deploy's way back after the failed boot below) fails fast too, so no health wait follows.
if (kind === "start") { process.stderr.write("Error response from daemon: scripted: nothing starts on this fake host\\n"); process.exit(1); }
// A new revision never boots here (an unfixed deploy has already stopped the container by then): failing fast keeps the run short.
if (kind === "run" && argv.includes("--detach")) { process.stderr.write("docker: Error response from daemon: scripted: no new container on this fake host\\n"); process.exit(125); }
out("");
`, { mode: 0o755 });
  return { binary, log };
}

function readLog(log: string): Invocation[] {
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Invocation) : [];
}

/** Every regular file under `root` whose bytes contain `needle`. */
function filesContaining(root: string, needle: string): string[] {
  const found: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && readFileSync(file).includes(needle)) found.push(file);
    }
  };
  walk(root);
  return found;
}

interface Result { readonly code: number | null; readonly stdout: string; readonly stderr: string; readonly text: string }
function runCli(args: readonly string[], cwd: string, home: string, docker: string, key: string): Promise<Result> {
  const env = { PATH: process.env.PATH ?? "", HOME: home, OMEGA_HOME: path.join(home, ".omega"), OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1",
    OMEGA_DOCKER_BIN: docker, [NAME_VAR]: SENTINEL, OMEGA_LOCAL_DEPLOY_KEY: key };
  return new Promise((done) => {
    execFile(process.execPath, [CLI, "deploy", ...args, "--local-docker", "--name", NAME], { cwd, env, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" },
      (error, stdout, stderr) => done({ code: error === null ? 0 : typeof error.code === "number" ? error.code : null, stdout, stderr, text: `${stdout}\n${stderr}` }));
  });
}

const suite = existsSync(CLI) ? describe : describe.skip;
const title = existsSync(CLI) ? "a plain deploy over a planted record whose live container is not this deployment's, through the real CLI"
  : `a plain deploy over a planted record whose live container is not this deployment's: SKIPPED, ${CLI} is missing (build it: pnpm --filter @omega/cli build)`;

suite(title, () => {
  let project: string, home: string, key: string;
  beforeEach(() => {
    project = fresh("project"); home = fresh("home"); key = newKey();
    cpSync(FIXTURE, project, { recursive: true });
  });

  describe.each([["unlabelled", false], ["unlabelled", true], ["other-project", false], ["other-project", true]] as const)(
    "the record's live container %s (record signed with this machine's key: %s)", (foreign, sign) => {
      it("is refused before anything changes: the foreign container is never stopped or removed, and its name is never printed", async () => {
        const recordDirectory = await plantRecord(project, sign ? key : undefined);
        const docker = fakeDocker(foreign);
        const result = await runCli(["--yes"], project, home, docker.binary, key);
        const invocations = readLog(docker.log);

        // The container survives: no docker call that stops, kills, removes, renames or otherwise changes it.
        const touching = invocations.filter((call) => call.argv.some((word) => word === FOREIGN || word === FOREIGN_ID || word.includes(FOREIGN)));
        for (const call of touching) expect(`docker ${call.argv.join(" ")}`, "only a read-only inspection names the foreign container").toMatch(/^docker (container )?inspect /u);
        // Refused before anything changes the host: only read-only questions were asked (no build, run, create, stop, rm, ...).
        for (const call of invocations) {
          const verb = call.argv[0] === "container" || call.argv[0] === "image" || call.argv[0] === "volume" || call.argv[0] === "network"
            ? call.argv[1]! : call.argv[0]!;
          expect(MUTATING.has(verb), `docker ${call.argv.join(" ")}`).toBe(false);
        }

        // A fixed refusal: exit 2, the live revision by number, and that it keeps serving.
        expect(result.code, result.text).toBe(2);
        expect(result.text).toMatch(/revision \d+/iu);
        expect(result.text).toMatch(/keeps serving/iu);

        // Nothing the record planted is printed: not the container's name or id, not the recorded secret name, not its value.
        expect(result.text).not.toContain(FOREIGN);
        expect(result.text).not.toContain(FOREIGN_ID);
        expect(result.text).not.toContain(NAME_VAR);
        expect(result.text).not.toContain(SENTINEL);
        for (const call of invocations) {
          expect(call.argv.join("\n")).not.toContain(SENTINEL);
          expect(call.argv.join("\n")).not.toContain(NAME_VAR);
          expect(JSON.stringify(call.envFiles)).not.toContain(SENTINEL);
          expect(JSON.stringify(call.envFiles)).not.toContain(NAME_VAR);
          // The one variable that holds the sentinel is the planted one, inherited from the user's shell.
          for (const [name, value] of Object.entries(call.env)) if (value.includes(SENTINEL)) expect(name).toBe(NAME_VAR);
        }
        expect(filesContaining(project, SENTINEL), "files under the project").toEqual([]);
        expect(filesContaining(recordDirectory, SENTINEL), "files under the record directory").toEqual([]);
        expect(filesContaining(home, SENTINEL), "files under the home").toEqual([]);
      }, 90_000);
    });
});
