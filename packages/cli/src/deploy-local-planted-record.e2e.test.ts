// End to end, through the real built CLI (node dist/index.js): a local deployment's record lives in the project
// (.omega/deploy/local/<name>/deployment.json), so a cloned repository can carry one this machine never wrote, naming a secret
// ("PLANTED_CLOUD_KEY") that happens to be set in the user's shell. A rollback, scale or env change must not read that name from the
// environment, print it as a `--secret` option, or hand its value to Docker, unless the revision is proven this machine's: its entry
// carries a secretsMac this user's local deploy key verifies, AND this Docker host holds the live revision's container and image with
// this deployment's labels and this project's owner label. Either half alone is not enough.
//
// Evidence class: a REAL CLI process against a FAKE docker, faked at the process boundary only (OMEGA_DOCKER_BIN points at a node
// script that logs each invocation and answers from a script). No real Docker, no network. The fake host holds nothing or a foreign
// owner's deployment for a signed record (RED), the live revision's labelled container and image for a record with no secrets MAC
// (RED: a clone's record, or one written before the MAC), or that container and image for a record signed with the key the CLI uses
// (GREEN). The key is the test setup's OMEGA_LOCAL_DEPLOY_KEY, handed to the CLI process.
//
// What the fake docker's log can and cannot show about environments: the CLI spawns docker with its own environment plus whatever
// it adds, so the planted variable the test puts in the child's environment is inherited by every docker process (that is how
// `docker run -e NAME` later passes a value without argv). The log therefore cannot tell inherited from added; the RED cases instead
// assert that docker was only ever asked read-only inspections (nothing that could carry a value into a container) and that no other
// variable carries the sentinel. The sentinel is an obvious test value and is asserted never to reach any output or any file.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withSecretsMac, type LocalRevision } from "@omega/agent-server";

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const SENTINEL = "sentinel-planted-0001";
const NAME = "planted", PREFIX = "omega-deploy", NAME_VAR = "PLANTED_CLOUD_KEY";
const CONTAINER = `${PREFIX}-${NAME}-r2`, IMAGE = `${PREFIX}-${NAME}:r2`;

interface Invocation { readonly argv: readonly string[]; readonly env: Readonly<Record<string, string>>; readonly envFiles: Readonly<Record<string, string>> }
type Host = "empty" | "foreign-owner" | "owned";

const roots: string[] = [];
const fresh = (label: string): string => { const dir = realpathSync(mkdtempSync(path.join(tmpdir(), `omega-planted-${label}-`))); roots.push(dir); return dir; };
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** The record a cloned repository would carry: revisions 1 and 2, 2 live, both recording the secret NAME (never a value). `signed`:
 * each entry carries the secretsMac this machine's key makes (a genuine record); unsigned, it is a clone's (or predates the MAC). */
function plantRecord(project: string, signed = false): string {
  const directory = path.join(project, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true });
  const revision = (n: number, status: string) => {
    const entry = { revision: n, image: `${PREFIX}-${NAME}:r${n}`, container: `${PREFIX}-${NAME}-r${n}`,
      createdAt: `2026-01-0${n}T00:00:00.000Z`, status, bundleSha256: "a".repeat(64), contentSha256: "b".repeat(64),
      environment: { env: { A: "0" }, secrets: [NAME_VAR] } } as unknown as LocalRevision;
    return signed ? withSecretsMac(entry, project, NAME) : entry;
  };
  writeFileSync(path.join(directory, "deployment.json"), `${JSON.stringify({ schema: "omega-local-deployment/1", name: NAME, prefix: PREFIX, port: 18771,
    volume: `${PREFIX}-${NAME}-data`, studio: false, current: 2, revisions: [revision(1, "replaced"), revision(2, "live")] }, null, 2)}\n`);
  return directory;
}

/** A fake docker: a node script that logs argv, environment and any --env-file content, and answers from `host`. */
function fakeDocker(host: Host, project: string): { readonly binary: string; readonly log: string } {
  const dir = fresh("docker"), log = path.join(dir, "docker.log"), binary = path.join(dir, "docker");
  const owner = host === "owned" ? createHash("sha256").update(realpathSync(project)).digest("hex")
    : createHash("sha256").update("/somewhere/else/entirely").digest("hex");
  // The host holds the live revision 2's container and image, and revision 1's image (a rollback checks it, labels and owner, before
  // anything about its secrets).
  const config = { log, host, owner, prefix: PREFIX, name: NAME, container: CONTAINER, images: { [IMAGE]: 2, [`${PREFIX}-${NAME}:r1`]: 1 }, bundle: "a".repeat(64) };
  writeFileSync(binary, `#!${process.execPath}
const fs = require("node:fs");
const config = ${JSON.stringify(config)};
const argv = process.argv.slice(2), envFiles = {};
argv.forEach((word, index) => {
  const file = word === "--env-file" ? argv[index + 1] : word.startsWith("--env-file=") ? word.slice(11) : undefined;
  if (file !== undefined) { try { envFiles[file] = fs.readFileSync(file, "utf8"); } catch { envFiles[file] = null; } }
});
fs.appendFileSync(config.log, JSON.stringify({ argv, env: process.env, envFiles }) + "\\n");
const [kind, verb] = argv;
if ((kind === "container" || kind === "image") && verb === "inspect") {
  const reference = argv[argv.length - 1], format = argv[argv.indexOf("--format") + 1] || "";
  const known = config.host !== "empty" && (kind === "container" ? reference === config.container : Object.hasOwn(config.images, reference));
  if (!known) { process.stderr.write("Error: No such " + kind + ": " + reference + "\\n"); process.exit(1); }
  const labels = { "org.omega.deploy.managed": "local-docker", "org.omega.deploy.prefix": config.prefix, "org.omega.deploy.name": config.name, "org.omega.deploy.owner": config.owner };
  // The live revision's container carries its revision label and runs the image the record names (its .Image is that image's id); each
  // image carries its own revision and bundle labels.
  const revision = kind === "container" ? 2 : config.images[reference];
  labels["org.omega.deploy.revision"] = String(revision);
  if (kind === "image") labels["org.omega.deploy.bundle-sha256"] = config.bundle;
  const imageId = "sha256:" + (revision === 2 ? "c" : "e").repeat(64);
  if (format === "{{json .Config.Labels}}") { process.stdout.write(JSON.stringify(labels) + "\\n"); process.exit(0); }
  const id = kind === "image" ? imageId : "d".repeat(64);
  process.stdout.write(JSON.stringify({ id, labels, ...(kind === "container" ? { image: "sha256:" + "c".repeat(64) } : {}) }) + "\\n");
  process.exit(0);
}
process.exit(0);
`, { mode: 0o755 });
  return { binary, log };
}

function readLog(log: string): Invocation[] {
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Invocation) : [];
}

/** Every regular file under `root` whose bytes contain `needle` (a walk, so a file written anywhere in the tree is found). */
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
function runCli(args: readonly string[], cwd: string, home: string, docker: string): Promise<Result> {
  const env = { PATH: process.env.PATH ?? "", HOME: home, OMEGA_HOME: path.join(home, ".omega"), OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1",
    OMEGA_DOCKER_BIN: docker, [NAME_VAR]: SENTINEL, OMEGA_LOCAL_DEPLOY_KEY: process.env.OMEGA_LOCAL_DEPLOY_KEY ?? "" };
  return new Promise((done) => {
    execFile(process.execPath, [CLI, "deploy", ...args, "--local-docker", "--name", NAME], { cwd, env, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" },
      (error, stdout, stderr) => done({ code: error === null ? 0 : typeof error.code === "number" ? error.code : null, stdout, stderr, text: `${stdout}\n${stderr}` }));
  });
}

const COMMANDS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["rollback 1", ["rollback", "1", "--yes"]],
  ["scale --memory 512m", ["scale", "--memory", "512m", "--yes"]],
  ["env set A=1", ["env", "set", "A=1", "--yes"]],
  ["env unset A", ["env", "unset", "A", "--yes"]]];

const suite = existsSync(CLI) ? describe : describe.skip;
// A clear reason when the build output is absent: the title says so (vitest prints skipped titles).
const title = existsSync(CLI) ? "a planted local deployment record, through the real CLI"
  : `a planted local deployment record, through the real CLI: SKIPPED, ${CLI} is missing (build it: pnpm --filter @omega/cli build)`;

suite(title, () => {
  let project: string, home: string, recordDirectory: string;
  beforeEach(() => { project = fresh("project"); home = fresh("home"); });

  describe.each([["empty", true], ["foreign-owner", true], ["owned", false]] as const)("RED: the revision is not proven this machine's (%s Docker host, signed record: %s)", (host, signed) => {
    it.each(COMMANDS)("%s: the planted name is not read, printed as --secret, or handed to Docker", async (_label, args) => {
      recordDirectory = plantRecord(project, signed);
      const docker = fakeDocker(host, project);
      const result = await runCli(args, project, home, docker.binary);

      // (2) refuses, naming no recorded secret at all (not even as missing), and does not succeed. A rollback checks revision 1's image
      // (it exists, with this project's owner label) before anything about its secrets, so on a host without it that is the refusal.
      expect(result.code, result.text).not.toBe(0);
      if (args[0] === "rollback" && host !== "owned") expect(result.text).toMatch(/Revision 1's image \S+ (is missing|was not built for this project)/u);
      // A rollback to an unsigned target is refused on that target's MAC; a scale or env change on a live revision not proven this
      // machine's (MAC and Docker labels) is refused before any recorded setting is read, naming the live revision.
      else if (args[0] === "rollback") expect(result.text).toContain(`Revision 1 of ${NAME} cannot be verified as written on this machine (its record's signature is missing or does not match), so its recorded settings are not run`);
      else expect(result.text).toMatch(/is refused: revision 2's record is not proven written on this machine \(its secrets MAC does not verify under this machine's key, or Docker does not hold it as this project's\), so neither its image nor its recorded settings are used\. Revision 2 keeps serving/u);
      expect(result.text).not.toContain(NAME_VAR);

      // (3) nothing says it read the name from the environment, and no printed command carries the planted name as --secret.
      expect(result.text.split("\n").filter((line) => /Using .* from your environment/.test(line))).toEqual([]);
      expect(result.text).not.toContain(`--secret ${NAME_VAR}`);
      expect(result.text).not.toMatch(/--secret[= ]+'?PLANTED_CLOUD_KEY/);

      // (1) the sentinel reaches no output, no docker argument, no --env-file, no other variable, and no file.
      expect(result.text).not.toContain(SENTINEL);
      // A signed record makes the CLI ask docker the ownership question; an unsigned one is refused on its MAC before docker is asked.
      const invocations = readLog(docker.log);
      if (signed) expect(invocations.length, "the CLI asked docker the ownership question").toBeGreaterThan(0);
      for (const call of invocations) {
        expect(call.argv.join("\n")).not.toContain(SENTINEL);
        expect(JSON.stringify(call.envFiles)).not.toContain(SENTINEL);
        // Read-only inspections only: nothing that could start a container, build an image or carry a value into one.
        expect(call.argv.slice(0, 2), call.argv.join(" ")).toSatisfy((words: string[]) => ["container", "image"].includes(words[0]!) && words[1] === "inspect");
        // The one variable that holds the sentinel is the planted one, inherited from the user's shell (see the file comment).
        for (const [key, value] of Object.entries(call.env)) if (value.includes(SENTINEL)) expect(key).toBe(NAME_VAR);
      }
      expect(filesContaining(project, SENTINEL), "files under the project").toEqual([]);
      expect(filesContaining(recordDirectory, SENTINEL), "files under the record directory").toEqual([]);
      expect(filesContaining(home, SENTINEL), "files under the home").toEqual([]);
    }, 90_000);
  });

  describe("GREEN: the revision is signed with this machine's key and this Docker host holds the deployment as this project's", () => {
    // The fake host holds the live revision's container and image with this deployment's labels and this project's owner hash, so the
    // proof passes and the planted-looking name (now this deployment's own) is read from the environment. Only that much is faked: the
    // fake answers every other docker call with success and no output, so the deployer behind it may stop at some later step. The
    // test therefore asserts only what happens up to and around the "Using ..." line, and that nothing carries the value in argv.
    it.each(COMMANDS)("%s: the recorded name is read from the environment, and its value never reaches argv, an env file or a file", async (_label, args) => {
      recordDirectory = plantRecord(project, true);
      const docker = fakeDocker("owned", project);
      const result = await runCli(args, project, home, docker.binary);

      expect(result.stdout.split("\n")).toContain(`Using ${NAME_VAR} from your environment.`);
      expect(result.text).not.toContain(SENTINEL);
      const invocations = readLog(docker.log);
      expect(invocations.some((call) => call.argv[0] === "container" && call.argv[1] === "inspect" && call.argv.at(-1) === CONTAINER)).toBe(true);
      expect(invocations.some((call) => call.argv[0] === "image" && call.argv[1] === "inspect" && call.argv.at(-1) === IMAGE)).toBe(true);
      for (const call of invocations) {
        expect(call.argv.join("\n")).not.toContain(SENTINEL);
        expect(JSON.stringify(call.envFiles)).not.toContain(SENTINEL);
        // A value goes only by passthrough: when docker is told about the name it is the bare name (`-e NAME`), never `NAME=value`.
        for (const [index, word] of call.argv.entries()) if (word.includes(NAME_VAR) && call.argv[index - 1] === "-e") expect(word).toBe(NAME_VAR);
      }
      expect(filesContaining(project, SENTINEL), "files under the project").toEqual([]);
      expect(filesContaining(recordDirectory, SENTINEL), "files under the record directory").toEqual([]);
      expect(filesContaining(home, SENTINEL), "files under the home").toEqual([]);
    }, 90_000);
  });
});
