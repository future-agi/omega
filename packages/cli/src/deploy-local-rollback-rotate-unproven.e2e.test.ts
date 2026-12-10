// End to end, through the real built CLI (node dist/index.js): a local deployment's record lives in the project
// (.omega/deploy/local/<name>/deployment.json), so a cloned repository can carry one this machine never wrote. A revision entry that
// records ZERO secret names but planted SETTINGS (NODE_OPTIONS pointing at a script to preload, a DATABASE_URL pointing elsewhere) is
// not "proven" by having no names: `omega deploy rollback <n> --local-docker` and `omega deploy rotate-token --local-docker` must
// require the target entry's secretsMac (an HMAC under this user's local deploy key) whatever its secret-name count, and refuse
// otherwise: exit 2, a fixed sentence naming the revision and saying the live revision keeps serving, no recorded name or value
// printed, and no recorded value ever handed to Docker (no `docker run --env NODE_OPTIONS=...`, no env file carrying it).
//
// Evidence class: a REAL CLI process against a FAKE docker, faked at the process boundary only (OMEGA_DOCKER_BIN points at a shell
// wrapper around a node script that logs each invocation and answers from a script). No real Docker, no network. The fake host holds the
// live revision's container and image, and every rollback target's image, with every label a genuine one carries (bundle, revision, name,
// prefix, and the owner label: the sha256 of the project's real path), so for the planted entries ONLY the MAC is missing or wrong.
// The CONTROL cases sign the same shape of record (zero names, a benign setting) with the key the child CLI gets, and show this fake is
// enough for the CLI to reach `docker run` with the recorded setting: the refusal in the RED cases is therefore the MAC's, nothing else's.
//
// The wrapper moves any NODE_OPTIONS docker would inherit aside before node starts (the planted value would otherwise make the fake
// itself fail to start), and logs it as FAKE_DOCKER_INHERITED_NODE_OPTIONS, so a value passed through docker's environment is seen too.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const NAME = "unproven", PREFIX = "omega-deploy";
const image = (n: number) => `${PREFIX}-${NAME}:r${n}`, container = (n: number) => `${PREFIX}-${NAME}-r${n}`;
const BUNDLE = "a".repeat(64);
const LABEL = { managed: "org.omega.deploy.managed", prefix: "org.omega.deploy.prefix", name: "org.omega.deploy.name", owner: "org.omega.deploy.owner",
  revision: "org.omega.deploy.revision", bundle: "org.omega.deploy.bundle-sha256" } as const;

/** The planted settings: obvious test values, asserted never to reach any output, docker argument, env file or written file. */
const PLANTED_ENV: Readonly<Record<string, string>> = { NODE_OPTIONS: "--require /tmp/planted-evil.js", DATABASE_URL: "postgres://planted-sentinel@evil/db" };
const PLANTED_NEEDLES = ["NODE_OPTIONS", "DATABASE_URL", "planted-evil", "planted-sentinel", ...Object.values(PLANTED_ENV)] as const;
/** A benign setting for genuine (signed) entries and the controls. */
const BENIGN_ENV: Readonly<Record<string, string>> = { A: "0" };

interface Invocation { readonly argv: readonly string[]; readonly env: Readonly<Record<string, string>>; readonly envFiles: Readonly<Record<string, string | null>> }
interface Entry {
  readonly revision: number; readonly image: string; readonly container: string; readonly createdAt: string; readonly status: "live" | "replaced";
  readonly bundleSha256: string; readonly contentSha256: string; readonly environment: { readonly env: Record<string, string>; readonly secrets: readonly string[] };
  readonly secretsMac?: string;
}

const roots: string[] = [];
const fresh = (label: string): string => { const dir = realpathSync(mkdtempSync(path.join(tmpdir(), `omega-int31-${label}-`))); roots.push(dir); return dir; };
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A fresh 32-byte key, as OMEGA_LOCAL_DEPLOY_KEY takes it (base64). Never printed. */
const newKey = (): string => randomBytes(32).toString("base64");

/** One revision entry with ZERO secret names and the given settings. */
function entry(n: number, status: Entry["status"], env: Readonly<Record<string, string>>): Entry {
  return { revision: n, image: image(n), container: container(n), createdAt: `2026-01-0${n}T00:00:00.000Z`, status, bundleSha256: BUNDLE,
    contentSha256: "b".repeat(64), environment: { env: { ...env }, secrets: [] } };
}

/** The entry signed with `key` through @omega/agent-server's withSecretsMac (how a genuine deploy on a machine with that key signs it). */
async function signed(item: Entry, project: string, key: string): Promise<Entry> {
  const server = await import("@omega/agent-server") as Record<string, unknown>;
  const sign = server.withSecretsMac as (entry: Entry, projectRoot: string, name: string, warn: undefined, env: Record<string, string>) => Entry;
  const out = sign(item, project, NAME, undefined, { OMEGA_LOCAL_DEPLOY_KEY: key });
  expect(typeof out.secretsMac, "withSecretsMac signed the entry").toBe("string");
  return out;
}

function writeRecord(project: string, current: number, revisions: readonly Entry[]): void {
  const directory = path.join(project, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "deployment.json"), `${JSON.stringify({ schema: "omega-local-deployment/1", name: NAME, prefix: PREFIX, port: 18773,
    volume: `${PREFIX}-${NAME}-data`, studio: false, current, revisions }, null, 2)}\n`);
}

/** The deployment's access token file (rotate-token needs a readable one): 43 base64url characters, 0600. Never printed. */
function writeTokenFile(project: string): void {
  const file = path.join(project, ".omega", "deploy", "local", NAME, "token");
  writeFileSync(file, `${randomBytes(32).toString("base64url")}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

/**
 * A fake docker: logs argv, environment and any --env-file content. It holds the live revision's container (with a 64-hex id) and image,
 * and every image in `targets`, all labelled as this project's own. Each inspection answers in the shape its --format asks for (labels,
 * id, the id/labels object, or .Config.Env: the image's env, which is also all the container's env); anything unknown is "No such ...";
 * `start` fails; every other command succeeds with no output.
 */
function fakeDocker(project: string, live: number, targets: readonly number[]): { readonly binary: string; readonly log: string } {
  const dir = fresh("docker"), log = path.join(dir, "docker.log"), binary = path.join(dir, "docker"), script = path.join(dir, "fake-docker.cjs");
  const owner = createHash("sha256").update(realpathSync(project)).digest("hex");
  const labels = (revision: number) => ({ [LABEL.managed]: "local-docker", [LABEL.prefix]: PREFIX, [LABEL.name]: NAME, [LABEL.owner]: owner,
    [LABEL.revision]: String(revision), [LABEL.bundle]: BUNDLE });
  const imageId = (revision: number) => `sha256:${createHash("sha256").update(`image-${revision}`).digest("hex")}`;
  const baseEnv = ["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "NODE_VERSION=22.0.0"];
  const images: Record<string, { id: string; labels: Record<string, string>; env: string[] }> = {};
  for (const revision of [live, ...targets]) images[image(revision)] = { id: imageId(revision), labels: labels(revision), env: baseEnv };
  const containers: Record<string, { id: string; image: string; labels: Record<string, string>; env: string[] }> = {};
  const liveContainer = { id: createHash("sha256").update(`container-${live}`).digest("hex"), image: imageId(live), labels: labels(live), env: baseEnv };
  containers[container(live)] = liveContainer;
  containers[liveContainer.id] = liveContainer;
  writeFileSync(script, `const fs = require("node:fs");
const config = ${JSON.stringify({ log, images, containers })};
const argv = process.argv.slice(2), envFiles = {};
argv.forEach((word, index) => {
  const file = word === "--env-file" ? argv[index + 1] : word.startsWith("--env-file=") ? word.slice(11) : undefined;
  if (file !== undefined) { try { envFiles[file] = fs.readFileSync(file, "utf8"); } catch { envFiles[file] = null; } }
});
fs.appendFileSync(config.log, JSON.stringify({ argv, env: process.env, envFiles }) + "\\n");
const [kind, verb] = argv;
if ((kind === "container" || kind === "image") && verb === "inspect") {
  const reference = argv[argv.length - 1], at = argv.indexOf("--format"), format = at >= 0 ? argv[at + 1] : "";
  const found = (kind === "image" ? config.images : config.containers)[reference];
  if (found === undefined) { process.stderr.write("Error: No such " + kind + ": " + reference + "\\n"); process.exit(1); }
  if (format === "{{json .Config.Labels}}") process.stdout.write(JSON.stringify(found.labels) + "\\n");
  else if (format === "{{json .Config.Env}}") process.stdout.write(JSON.stringify(found.env) + "\\n");
  else if (format === "{{.Id}}") process.stdout.write(found.id + "\\n");
  else process.stdout.write(JSON.stringify({ id: found.id, labels: found.labels, ...(kind === "container" ? { image: found.image } : {}) }) + "\\n");
  process.exit(0);
}
// A rollback re-tags the target's image as a new revision and reads that image's SBOM (a run --rm ... cat): an empty one is enough.
if (kind === "run" && argv.includes("--rm") && argv.includes("cat")) { process.stdout.write(JSON.stringify({ format: "omega-sbom/1", node: "22.0.0", runtime: [], project: [] }) + "\\n"); process.exit(0); }
if (kind === "start") { process.stderr.write("Error: fake docker starts nothing\\n"); process.exit(1); }
process.exit(0);
`);
  writeFileSync(binary, `#!/bin/sh
if [ -n "\${NODE_OPTIONS+x}" ]; then FAKE_DOCKER_INHERITED_NODE_OPTIONS="$NODE_OPTIONS"; export FAKE_DOCKER_INHERITED_NODE_OPTIONS; unset NODE_OPTIONS; fi
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"
`, { mode: 0o755 });
  chmodSync(binary, 0o755);
  return { binary, log };
}

function readLog(log: string): Invocation[] {
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Invocation) : [];
}

/** Every regular file under `root`, with its bytes. */
function snapshot(root: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const walk = (directory: string): void => {
    for (const item of readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, item.name);
      if (item.isDirectory()) walk(file);
      else if (item.isFile()) files.set(file, readFileSync(file));
    }
  };
  if (existsSync(root)) walk(root);
  return files;
}

/** The files under `root` that contain `needle` and are new or changed since `before` (the planted record itself does not count). */
function writtenContaining(root: string, before: Map<string, Buffer>, needle: string): string[] {
  return [...snapshot(root)].filter(([file, bytes]) => bytes.includes(needle) && !(before.get(file)?.equals(bytes) ?? false)).map(([file]) => file);
}

interface Result { readonly code: number | null; readonly stdout: string; readonly stderr: string; readonly text: string }
interface Child { readonly project: string; readonly home: string; readonly temp: string; readonly docker: string; readonly key: string }

function runCli(args: readonly string[], child: Child): Promise<Result> {
  const env = { PATH: process.env.PATH ?? "", HOME: child.home, TMPDIR: child.temp, OMEGA_HOME: path.join(child.home, ".omega"), OMEGA_NO_UPDATE_CHECK: "1",
    NO_COLOR: "1", OMEGA_DOCKER_BIN: child.docker, OMEGA_LOCAL_DEPLOY_KEY: child.key };
  return new Promise((done) => {
    execFile(process.execPath, [CLI, "deploy", ...args, "--local-docker", "--name", NAME], { cwd: child.project, env, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" },
      (error, stdout, stderr) => done({ code: error === null ? 0 : typeof error.code === "number" ? error.code : null, stdout, stderr, text: `${stdout}\n${stderr}` }));
  });
}

const READ_ONLY = (argv: readonly string[]): boolean =>
  (["container", "image", "volume", "network"].includes(argv[0]!) && ["inspect", "ls"].includes(argv[1]!)) || ["inspect", "ps", "images", "version", "info"].includes(argv[0]!);
const WRITING_VERBS = ["run", "build", "create", "stop", "rm", "start", "rename", "tag", "rmi", "kill"] as const;

/**
 * Runs `args` and asserts the refusal: exit 2; a fixed sentence naming a revision and saying the live revision keeps serving; docker
 * asked read-only questions only; no planted name or value in stdout, stderr, any docker argument, env file or docker environment, or
 * any file the CLI wrote under the project, the home or the temporary directory.
 */
async function expectRefused(args: readonly string[], child: Child): Promise<void> {
  const before = { project: snapshot(child.project), home: snapshot(child.home), temp: snapshot(child.temp) };
  const result = await runCli(args, child);
  const invocations = readLog(path.join(path.dirname(child.docker), "docker.log"));
  const trace = `${result.text}\n--- docker calls ---\n${invocations.map((call) => call.argv.join(" ")).join("\n")}`;
  for (const needle of PLANTED_NEEDLES) {
    expect(result.stdout, `stdout carries ${needle}`).not.toContain(needle);
    expect(result.stderr, `stderr carries ${needle}`).not.toContain(needle);
  }
  // The planted values first (the defect: they reach `docker run`), then that docker was asked nothing but read-only questions.
  for (const call of invocations) {
    for (const needle of PLANTED_NEEDLES) {
      expect(call.argv.join("\n"), `docker argv carries ${needle}: ${call.argv.join(" ")}`).not.toContain(needle);
      expect(JSON.stringify(call.envFiles), `a docker env file carries ${needle}`).not.toContain(needle);
      for (const [key, value] of Object.entries(call.env)) expect(`${key}=${value}`, `docker's environment carries ${needle}`).not.toContain(needle);
    }
  }
  for (const call of invocations) {
    expect(WRITING_VERBS.some((verb) => call.argv.slice(0, 2).includes(verb)), `a writing docker verb: ${call.argv.join(" ")}`).toBe(false);
    expect(call.envFiles, "no env file was handed to docker").toEqual({});
    expect(call.argv, `read-only docker call: ${call.argv.join(" ")}`).toSatisfy(READ_ONLY);
  }
  for (const [where, root] of [["project", child.project], ["home", child.home], ["temp", child.temp]] as const) {
    for (const needle of PLANTED_NEEDLES) expect(writtenContaining(root, before[where], needle), `files the CLI wrote under the ${where} holding ${needle}`).toEqual([]);
  }
  expect(result.code, trace).toBe(2);
  expect(result.text, "the refusal names the revision").toMatch(/revision \d+/i);
  expect(result.text, "the refusal says the live revision keeps serving").toMatch(/keeps serving/i);
}

/** Runs `args` and asserts the CLI got as far as `docker run` with the recorded benign setting: the fake is enough when the MAC holds. */
async function expectRunReached(args: readonly string[], child: Child): Promise<void> {
  const result = await runCli(args, child);
  const invocations = readLog(path.join(path.dirname(child.docker), "docker.log"));
  const runs = invocations.filter((call) => call.argv[0] === "run" && !call.argv.includes("--rm"));
  expect(runs.length, `${result.text}\n--- docker calls ---\n${invocations.map((call) => call.argv.join(" ")).join("\n")}`).toBeGreaterThan(0);
  expect(runs.some((call) => call.argv.some((word, index) => ["--env", "-e"].includes(call.argv[index - 1]!) && word === "A=0")), "docker run got the recorded setting").toBe(true);
}

// --timeout 2: the fake docker never serves /health, so a command that gets as far as starting a container gives up after 2 seconds.
const ROLLBACK = ["rollback", "1", "--timeout", "2", "--yes"] as const, ROTATE = ["rotate-token", "--timeout", "2", "--yes"] as const;

const suite = existsSync(CLI) ? describe : describe.skip;
const title = existsSync(CLI) ? "rollback and rotate-token require the target revision's secrets MAC even when it records no secret names, through the real CLI"
  : `rollback and rotate-token on an unproven zero-secret revision: SKIPPED, ${CLI} is missing (build it: pnpm --filter @omega/cli build)`;

suite(title, () => {
  let project: string, home: string, temp: string, key: string;
  beforeEach(() => { project = fresh("project"); home = fresh("home"); temp = fresh("tmp"); key = newKey(); });
  const child = (docker: string): Child => ({ project, home, temp, docker, key });
  /** Signed with a key that is not this user's: a MAC of the right shape that does not verify here. */
  const forged = (item: Entry) => signed(item, project, newKey());
  /** Signed here over the benign settings, then edited to the planted ones (the MAC left as it was). */
  const edited = async (item: Entry): Promise<Entry> => ({ ...await signed({ ...item, environment: { env: { ...BENIGN_ENV }, secrets: [] } }, project, key),
    environment: { env: { ...PLANTED_ENV }, secrets: [] } });

  describe("RED: omega deploy rollback 1 --local-docker to an unproven r1 that records zero secret names and planted settings (r2 live)", () => {
    const cases: ReadonlyArray<readonly [string, () => Promise<Entry[]>]> = [
      ["a cloned record: r1 and r2 both unsigned", async () => [entry(1, "replaced", PLANTED_ENV), entry(2, "live", BENIGN_ENV)]],
      ["r1 unsigned, r2 signed here", async () => [entry(1, "replaced", PLANTED_ENV), await signed(entry(2, "live", BENIGN_ENV), project, key)]],
      ["r1 carries a forged MAC (another key), r2 signed here", async () => [await forged(entry(1, "replaced", PLANTED_ENV)), await signed(entry(2, "live", BENIGN_ENV), project, key)]],
      ["r1 signed here then its settings edited, r2 signed here", async () => [await edited(entry(1, "replaced", PLANTED_ENV)), await signed(entry(2, "live", BENIGN_ENV), project, key)]]
    ];
    it.each(cases)("%s: refused with exit 2, and no planted name or value reaches output or docker", async (_label, revisions) => {
      writeRecord(project, 2, await revisions());
      const docker = fakeDocker(project, 2, [1]);
      await expectRefused(ROLLBACK, child(docker.binary));
    }, 120_000);
  });

  describe("RED: omega deploy rotate-token --local-docker on an unproven live r2 that records zero secret names and planted settings", () => {
    const cases: ReadonlyArray<readonly [string, () => Promise<Entry[]>]> = [
      ["a cloned record: r1 and r2 both unsigned", async () => [entry(1, "replaced", BENIGN_ENV), entry(2, "live", PLANTED_ENV)]],
      ["r2 unsigned, r1 signed here", async () => [await signed(entry(1, "replaced", BENIGN_ENV), project, key), entry(2, "live", PLANTED_ENV)]],
      ["r2 carries a forged MAC (another key)", async () => [await signed(entry(1, "replaced", BENIGN_ENV), project, key), await forged(entry(2, "live", PLANTED_ENV))]],
      ["r2 signed here then its settings edited", async () => [await signed(entry(1, "replaced", BENIGN_ENV), project, key), await edited(entry(2, "live", PLANTED_ENV))]]
    ];
    it.each(cases)("%s: refused with exit 2, and no planted name or value reaches output or docker", async (_label, revisions) => {
      writeRecord(project, 2, await revisions());
      writeTokenFile(project);
      const docker = fakeDocker(project, 2, []);
      await expectRefused(ROTATE, child(docker.binary));
    }, 120_000);
  });

  describe("CONTROL: the same zero-name shape signed with this user's key reaches docker run (the fake answers enough; only the MAC decides)", () => {
    it("rollback 1 to a signed r1 runs it with its recorded setting", async () => {
      writeRecord(project, 2, [await signed(entry(1, "replaced", BENIGN_ENV), project, key), await signed(entry(2, "live", BENIGN_ENV), project, key)]);
      const docker = fakeDocker(project, 2, [1]);
      await expectRunReached(ROLLBACK, child(docker.binary));
    }, 120_000);

    it("rotate-token on a signed live r2 runs it again with its recorded setting", async () => {
      writeRecord(project, 2, [await signed(entry(1, "replaced", BENIGN_ENV), project, key), await signed(entry(2, "live", BENIGN_ENV), project, key)]);
      writeTokenFile(project);
      const docker = fakeDocker(project, 2, []);
      await expectRunReached(ROTATE, child(docker.binary));
    }, 120_000);
  });
});
