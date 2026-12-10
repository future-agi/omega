// End to end, through the real built CLI (node dist/index.js): `omega deploy scale`, `env set` and `env unset --local-docker` make a new
// revision FROM the live revision's recorded image and keep its recorded settings. The record lives in the project
// (.omega/deploy/local/<name>/deployment.json), so a cloned repository can carry one this machine never wrote: settings it planted
// (PLANTED_SETTING_NAME=planted-value-sentinel) and an image it names (another project's). Such a change must not act on the live entry
// unless it is proven written on this machine: its secrets MAC verifies under this user's key AND this Docker host holds the live
// revision's container and image as this project's (revisionNamesProvenHere), AND the recorded image is this deployment's own name
// (<prefix>-<name>:r<n>). Otherwise it is refused (exit 2) before anything is built or started, with fixed text naming the revision and
// saying the live revision keeps serving, and nothing from the record (a setting's name or value, the image name) is printed or handed
// to Docker.
//
// Evidence class: a REAL CLI process against a FAKE docker, faked at the process boundary only (OMEGA_DOCKER_BIN points at a node
// script that logs each invocation, any --env-file content and any build context's Dockerfile, and answers from a script). No real
// Docker, no network. Entries are signed through @omega/agent-server's withSecretsMac with the key the child CLI gets as
// OMEGA_LOCAL_DEPLOY_KEY.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withSecretsMac, type LocalRevision } from "@omega/agent-server";

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const NAME = "reuseproof", PREFIX = "omega-deploy";
const PLANTED_NAME = "PLANTED_SETTING_NAME", PLANTED_VALUE = "planted-value-sentinel", PLANTED_IMAGE_TOKEN = "plantedimg";
const FOREIGN_IMAGE = `otherproj-${PLANTED_IMAGE_TOKEN}-evil:latest`;
const PLANTED = [PLANTED_NAME, PLANTED_VALUE, PLANTED_IMAGE_TOKEN] as const;
const image = (n: number) => `${PREFIX}-${NAME}:r${n}`, container = (n: number) => `${PREFIX}-${NAME}-r${n}`;
const BUNDLE = "a".repeat(64);
const LABEL = { managed: "org.omega.deploy.managed", prefix: "org.omega.deploy.prefix", name: "org.omega.deploy.name", owner: "org.omega.deploy.owner",
  revision: "org.omega.deploy.revision", bundle: "org.omega.deploy.bundle-sha256" } as const;

interface Invocation {
  readonly argv: readonly string[]; readonly env: Readonly<Record<string, string>>; readonly envFiles: Readonly<Record<string, string | null>>;
  readonly dockerfile?: string | null;
}

const roots: string[] = [];
const fresh = (label: string): string => { const dir = realpathSync(mkdtempSync(path.join(tmpdir(), `omega-reuse-${label}-`))); roots.push(dir); return dir; };
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const newKey = (): string => randomBytes(32).toString("base64");

/** One revision entry as a deploy records it, with a planted setting beside A (which env unset removes). */
function entry(n: number, status: "live" | "replaced", imageRef = image(n)): LocalRevision {
  return { revision: n, image: imageRef, container: container(n), createdAt: `2026-01-0${n}T00:00:00.000Z`, status, bundleSha256: BUNDLE,
    contentSha256: "b".repeat(64), environment: { env: { A: "0", [PLANTED_NAME]: PLANTED_VALUE }, secrets: [] } } as unknown as LocalRevision;
}
const sign = (item: LocalRevision, project: string, key: string): LocalRevision => withSecretsMac(item, project, NAME, undefined, { OMEGA_LOCAL_DEPLOY_KEY: key });
const forged = (item: LocalRevision): LocalRevision => ({ ...item, secretsMac: "0123456789abcdef".repeat(4) }) as LocalRevision;

function writeRecord(project: string, revisions: readonly LocalRevision[]): void {
  const directory = path.join(project, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "deployment.json"), `${JSON.stringify({ schema: "omega-local-deployment/1", name: NAME, prefix: PREFIX, port: 18773,
    volume: `${PREFIX}-${NAME}-data`, studio: false, current: 2, revisions }, null, 2)}\n`);
}

/**
 * A fake docker holding the live revision 2's container (labelled as this project's, revision 2) running the image `liveImageRef`, which
 * it holds with every label a genuine image of revision 2 carries; `imageOwner: "foreign"` gives that image another project's owner hash.
 * Inspections answer in the shape their --format asks for; anything unknown is "No such ..."; a `build` has its context's Dockerfile
 * logged; every other command succeeds with no output.
 */
function fakeDocker(project: string, liveImageRef: string, imageOwner: "this" | "foreign" = "this"): { readonly binary: string; readonly log: string } {
  const dir = fresh("docker"), log = path.join(dir, "docker.log"), binary = path.join(dir, "docker");
  const ours = createHash("sha256").update(realpathSync(project)).digest("hex");
  const foreign = createHash("sha256").update("/somewhere/else/otherproj").digest("hex");
  const labels = (owner: string) => ({ [LABEL.managed]: "local-docker", [LABEL.prefix]: PREFIX, [LABEL.name]: NAME, [LABEL.owner]: owner,
    [LABEL.revision]: "2", [LABEL.bundle]: BUNDLE });
  const imageId = `sha256:${createHash("sha256").update("image-2").digest("hex")}`;
  const images = { [liveImageRef]: { id: imageId, labels: labels(imageOwner === "this" ? ours : foreign) } };
  const containers = { [container(2)]: { id: createHash("sha256").update("container-2").digest("hex"), image: imageId, labels: labels(ours) } };
  writeFileSync(binary, `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const config = ${JSON.stringify({ log, images, containers })};
const argv = process.argv.slice(2), envFiles = {};
argv.forEach((word, index) => {
  const file = word === "--env-file" ? argv[index + 1] : word.startsWith("--env-file=") ? word.slice(11) : undefined;
  if (file !== undefined) { try { envFiles[file] = fs.readFileSync(file, "utf8"); } catch { envFiles[file] = null; } }
});
const record = { argv, env: process.env, envFiles };
if (argv[0] === "build") { try { record.dockerfile = fs.readFileSync(path.join(argv[argv.length - 1], "Dockerfile"), "utf8"); } catch { record.dockerfile = null; } }
fs.appendFileSync(config.log, JSON.stringify(record) + "\\n");
const [kind, verb] = argv;
if ((kind === "container" || kind === "image") && verb === "inspect") {
  const reference = argv[argv.length - 1], at = argv.indexOf("--format"), format = at >= 0 ? argv[at + 1] : "";
  const found = (kind === "image" ? config.images : config.containers)[reference];
  if (found === undefined) { process.stderr.write("Error: No such " + kind + ": " + reference + "\\n"); process.exit(1); }
  if (format === "{{json .Config.Labels}}") process.stdout.write(JSON.stringify(found.labels) + "\\n");
  else if (format === "{{.Id}}") process.stdout.write(found.id + "\\n");
  else process.stdout.write(JSON.stringify(found) + "\\n");
  process.exit(0);
}
if (kind === "start") { process.stderr.write("Error: fake docker starts nothing\\n"); process.exit(1); }
process.exit(0);
`, { mode: 0o755 });
  return { binary, log };
}

function readLog(log: string): Invocation[] {
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Invocation) : [];
}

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
/** Files under `root` that contain `needle` and are new or changed since `before` (the planted record itself does not count). */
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

/** Runs `args` and asserts the refusal: exit 2, fixed text naming the revision and that the live one keeps serving, read-only docker only,
 * and no planted name, value or image token in stdout, stderr, any docker argv, env, env file or Dockerfile, or any file the CLI wrote. */
async function expectRefused(args: readonly string[], child: Child): Promise<void> {
  const before = { project: snapshot(child.project), home: snapshot(child.home), temp: snapshot(child.temp) };
  const result = await runCli(args, child);
  expect(result.code, result.text).toBe(2);
  expect(result.text, "the refusal names the revision").toMatch(/revision \d+/iu);
  expect(result.text, "the refusal says the live revision keeps serving").toMatch(/keeps serving/iu);
  for (const planted of PLANTED) {
    expect(result.stdout, `stdout holds ${planted}`).not.toContain(planted);
    expect(result.stderr, `stderr holds ${planted}`).not.toContain(planted);
  }
  const invocations = readLog(path.join(path.dirname(child.docker), "docker.log"));
  for (const call of invocations) {
    expect(call.argv, `a docker call that is not a read-only inspection: ${call.argv.join(" ")}`).toSatisfy(READ_ONLY);
    for (const planted of PLANTED) {
      expect(call.argv.join("\n"), `docker argv holds ${planted}`).not.toContain(planted);
      expect(JSON.stringify(call.envFiles), `a docker --env-file holds ${planted}`).not.toContain(planted);
      expect(call.dockerfile ?? "", `a docker build context holds ${planted}`).not.toContain(planted);
      for (const [key, value] of Object.entries(call.env)) expect(`${key}=${value}`, `docker's environment holds ${planted}`).not.toContain(planted);
    }
  }
  for (const [where, root] of [["project", child.project], ["home", child.home], ["temp", child.temp]] as const) {
    for (const planted of PLANTED) expect(writtenContaining(root, before[where], planted), `files the CLI wrote under the ${where} holding ${planted}`).toEqual([]);
  }
}

const COMMANDS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["scale --memory 512m", ["scale", "--memory", "512m", "--yes"]],
  ["env set FEATURE=on", ["env", "set", "FEATURE=on", "--yes"]],
  ["env unset A", ["env", "unset", "A", "--yes"]]];

const suite = existsSync(CLI) ? describe : describe.skip;
const title = existsSync(CLI) ? "scale and env set/unset act on the live revision only when it is proven this machine's, through the real CLI"
  : `scale and env set/unset on an unproven live revision, through the real CLI: SKIPPED, ${CLI} is missing (build it: pnpm --filter @omega/cli build)`;

suite(title, () => {
  let project: string, home: string, temp: string, key: string;
  beforeEach(() => { project = fresh("project"); home = fresh("home"); temp = fresh("tmp"); key = newKey(); });
  const child = (docker: string): Child => ({ project, home, temp, docker, key });

  describe("(a) UNSIGNED: the live entry has no secrets MAC, though Docker holds it as this project's", () => {
    it.each(COMMANDS)("%s is refused before anything is built, and nothing from the record is printed or handed to Docker", async (_label, args) => {
      writeRecord(project, [entry(1, "replaced"), entry(2, "live")]);
      await expectRefused(args, child(fakeDocker(project, image(2)).binary));
    }, 120_000);
  });

  describe("(b) FORGED: the live entry carries a secrets MAC this key does not verify", () => {
    it.each(COMMANDS)("%s is refused before anything is built, and nothing from the record is printed or handed to Docker", async (_label, args) => {
      writeRecord(project, [forged(entry(1, "replaced")), forged(entry(2, "live"))]);
      await expectRefused(args, child(fakeDocker(project, image(2)).binary));
    }, 120_000);
  });

  describe("(c1) FOREIGN IMAGE NAME: a signed live entry names another project's image, which Docker reports with this deployment's labels", () => {
    it.each(COMMANDS)("%s is refused, and neither the image name nor a recorded setting is printed or handed to Docker", async (_label, args) => {
      writeRecord(project, [sign(entry(1, "replaced"), project, key), sign(entry(2, "live", FOREIGN_IMAGE), project, key)]);
      await expectRefused(args, child(fakeDocker(project, FOREIGN_IMAGE).binary));
    }, 120_000);
  });

  describe("(c2) FOREIGN IMAGE OWNER: a signed live entry whose image Docker labels with another project's owner hash", () => {
    it.each(COMMANDS)("%s is refused, and nothing from the record is printed or handed to Docker", async (_label, args) => {
      writeRecord(project, [sign(entry(1, "replaced"), project, key), sign(entry(2, "live"), project, key)]);
      await expectRefused(args, child(fakeDocker(project, image(2), "foreign").binary));
    }, 120_000);
  });

  describe("GREEN control: a signed entry naming this deployment's image, held by Docker as this project's", () => {
    // Only the proof is faked: the deployer behind it may stop at a later step against this fake (the relabelled image's SBOM), so the
    // control asserts only that it got past the proof and built FROM the live revision's own image.
    it.each(COMMANDS)("%s passes the proof and builds FROM revision 2's image", async (_label, args) => {
      writeRecord(project, [sign(entry(1, "replaced"), project, key), sign(entry(2, "live"), project, key)]);
      const docker = fakeDocker(project, image(2));
      const result = await runCli(args, child(docker.binary));
      const builds = readLog(docker.log).filter((call) => call.argv[0] === "build");
      expect(builds.length, result.text).toBeGreaterThan(0);
      expect(builds[0]!.dockerfile ?? "", result.text).toMatch(new RegExp(`^FROM ${image(2).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\n`, "u"));
    }, 120_000);
  });
});
