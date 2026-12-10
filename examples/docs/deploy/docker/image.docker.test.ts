// The Docker page, run for real: build the CLI image from this checkout, then run the commands the
// page shows in a container. CI's `docker-image` job builds the image and runs `help` and
// `--version`; this file also checks what CI does not: state on a mounted directory, a model server
// reached from the container, and the web console on a published port.
//
//   OMEGA_DOCS_DOCKER=1 node --import tsx --test examples/docs/deploy/docker/image.docker.test.ts
//
// Set OMEGA_DOCS_DOCKER_IMAGE=<tag> to reuse an image you built, and OMEGA_DOCS_LIVE_OLLAMA=<model> (for
// example qwen2.5:0.5b) to run a spec on that model in a local Ollama through `--backend gateway`. The
// container names start with omega-docs-docker-; every container and the image it built are removed at the end.
//
// The two `docker run` commands the page shows ("Keep state and pass credentials" and "`omega web` in
// a container") are read from the page itself, so a reader's copy and this test cannot drift apart.
// Only these substitutions are made, and every `$ docker ...` line printed below is the command that
// ran, with the same substitutions shown in reverse:
//   omega-cli          -> the image this test built (or OMEGA_DOCS_DOCKER_IMAGE)
//   $PWD               -> a scratch project directory under .omega/ in this checkout
//   --backend openai   -> dropped with -e OPENAI_API_KEY (the free echo model) unless OMEGA_DOCS_LIVE=1 and a key
//   --rm, 8787:8787    -> -d --name <container>, and an ephemeral host port, for the web console
// Two variants also run, each printed as it ran: without --durable (no state) and without -w (starts in /app).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { REPO } from "./container-command.ts";

// The page has the reader export one OMEGA_STORE_KEY and keep it; with none in this shell, make one the same way.
process.env.OMEGA_STORE_KEY ||= randomBytes(32).toString("base64");
const wanted = process.env.OMEGA_DOCS_DOCKER === "1";
const dockerUp = wanted && spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const skip = !wanted ? "set OMEGA_DOCS_DOCKER=1 to build and run the image" : !dockerUp ? "no Docker daemon" : undefined;
const ollamaModel = process.env.OMEGA_DOCS_LIVE_OLLAMA ?? "";
const openai = process.env.OMEGA_DOCS_LIVE === "1" && (process.env.OPENAI_API_KEY ?? "") !== "";
const tag = process.env.OMEGA_DOCS_DOCKER_IMAGE ?? `omega-docs-docker-cli:${process.pid}`;
const built = process.env.OMEGA_DOCS_DOCKER_IMAGE === undefined;
// Under the checkout, because Colima shares the home directory with its VM and not the temp dir.
const work = join(REPO, ".omega", `docs-docker-${process.pid}`);
const containers: string[] = [];

/**
 * The argv of the page's `docker run` command whose text contains `marker`: the fence's lines joined
 * at their trailing `\`, split on spaces, with double quotes removed. The leading `docker` is dropped.
 */
export function pageCommand(marker: string): string[] {
  const page = readFileSync(join(REPO, "docs/public-docs/deploy/docker.md"), "utf8");
  const fences = [...page.matchAll(/```text[^\n]*\n([\s\S]*?)```/g)].map((match) => match[1]!);
  const body = fences.find((fence) => fence.includes(marker));
  assert.ok(body !== undefined, `the Docker page has a command containing ${marker}`);
  const line = body.replace(/\\\n\s*/g, " ").trim();
  assert.ok(!line.includes("\n"), "the command is one docker run");
  const argv = [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]!);
  assert.equal(argv[0], "docker");
  return argv.slice(1);
}

/** `argv` with each `[from, to]` pair of adjacent words replaced; `to` may be empty to drop them. */
function replacePair(argv: readonly string[], from: readonly [string, string], to: readonly string[]): string[] {
  const at = argv.findIndex((word, index) => word === from[0] && argv[index + 1] === from[1]);
  assert.ok(at >= 0, `the page's command has ${from.join(" ")}`);
  return [...argv.slice(0, at), ...to, ...argv.slice(at + 2)];
}

/** The page's state command with this test's substitutions, so it can run here. */
function stateCommand(): string[] {
  let argv = pageCommand("run --spec").map((word) => (word === "omega-cli" ? tag : word.replace("$PWD", work)));
  if (!openai) {
    argv = replacePair(argv, ["-e", "OPENAI_API_KEY"], []);
    argv = replacePair(argv, ["--backend", "openai"], []);
  }
  return argv;
}

/** The line a reader would type for `argv`: the substitutions shown in reverse. */
function shown(argv: readonly string[]): string {
  const words = argv.map((word) => {
    const back = word === tag ? "omega-cli" : word.replace(work, "$PWD");
    return /[\s"$]/.test(back) ? `"${back}"` : back;
  });
  return `$ docker ${words.join(" ")}`;
}

function docker(args: readonly string[], timeout = 120_000) {
  const result = spawnSync("docker", args, { encoding: "utf8", timeout });
  return { code: result.status, out: result.stdout ?? "", err: result.stderr ?? "" };
}

function log(line: string): void {
  process.stdout.write(`${line}\n`);
}

function hostStore(): string {
  const store = join(work, ".omega", "runs.json");
  return existsSync(store) ? readFileSync(store, "utf8") : "";
}

before(() => {
  if (skip !== undefined) return;
  if (built) {
    const build = docker(["build", "-t", tag, REPO], 1_800_000);
    assert.equal(build.code, 0, build.err.slice(-2000));
  }
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "omega.agent.json"), readFileSync(join(REPO, "omega.agent.json")));
});

after(() => {
  for (const name of containers) docker(["rm", "-f", name]);
  rmSync(work, { recursive: true, force: true });
  if (skip === undefined && built) docker(["image", "rm", "-f", tag]);
});

test("the image prints the CLI's version and runs as the node user", { skip }, () => {
  const argv = ["run", "--rm", "-e", "NODE_NO_WARNINGS=1", tag, "--version"];
  const version = docker(argv);
  const pkg = JSON.parse(readFileSync(join(REPO, "packages/cli/package.json"), "utf8")) as { version: string };
  log(`${shown(argv)}\n${version.out.trim()}`);
  assert.equal(version.code, 0, version.err);
  assert.match(version.out, new RegExp(pkg.version.replace(/\./g, "\\.")));
  const user = docker(["run", "--rm", "--entrypoint", "id", tag, "-un"]);
  assert.equal(user.out.trim(), "node");
});

test("the page's command, as written, runs the spec in the mounted project and leaves its state there", { skip }, () => {
  const argv = stateCommand();
  assert.ok(argv.includes("-w") && argv.includes("omega.agent.json"), "a relative --spec, resolved from -w");
  assert.ok(!argv.includes("--user"), "no --user: the page does not pass one");
  assert.ok(argv.includes("--durable"));

  const stateless = argv.filter((word) => word !== "--durable");
  const plain = docker(stateless, 300_000);
  log(`${shown(stateless)}\n${plain.out.trim()}\non the host: ${existsSync(join(work, ".omega")) ? "a .omega/ directory" : "no .omega/ directory"}`);
  assert.equal(plain.code, 0, plain.err);
  assert.equal(existsSync(join(work, ".omega")), false, "without --durable, omega run keeps no state");

  const run = docker(argv, 300_000);
  log(`${shown(argv)}\n${run.out.trim()}`);
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, openai ? /\S/ : /^Echo: hello/m);
  const store = hostStore();
  assert.ok(store.length > 0, "the run store is on the host, not in the container");
  log(`on the host: .omega/runs.json, ${store.length} bytes`);
});

test("without -w the container starts in /app: a relative --spec is not found, and state stays in the container", { skip }, () => {
  const noWorkdir = replacePair(stateCommand(), ["-w", "/work"], []);
  const missing = docker(noWorkdir);
  log(`${shown(noWorkdir)}\nexit ${missing.code}: ${missing.err.trim().split("\n").find((line) => line.includes("cannot read the agent spec")) ?? missing.err.trim()}`);
  assert.notEqual(missing.code, 0);
  assert.match(missing.err, /cannot read the agent spec omega\.agent\.json: no such file/);

  const before = hostStore();
  const absolute = noWorkdir.map((word) => (word === "omega.agent.json" ? "/work/omega.agent.json" : word));
  const run = docker(absolute);
  log(`${shown(absolute)}\nexit ${run.code}`);
  assert.equal(run.code, 0, run.err);
  assert.equal(hostStore(), before, "the host copy did not change: the state went to /app/.omega");
});

test("with --user and your own uid the run writes the mounted directory as that uid", { skip }, () => {
  const uid = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;
  const argv = stateCommand();
  const asYou = [argv[0]!, "--user", uid, ...argv.slice(1)];
  rmSync(join(work, ".omega"), { recursive: true, force: true });
  const run = docker(asYou);
  log(`${shown(asYou).replace(uid, "<uid:gid>")}\nexit ${run.code}`);
  assert.equal(run.code, 0, run.err);
  assert.ok(hostStore().length > 0);
});

test("a spec runs on a model server outside the container through --backend gateway", { skip: skip ?? (ollamaModel === "" ? "set OMEGA_DOCS_LIVE_OLLAMA=<model> to use a local Ollama" : undefined) }, () => {
  const argv = [
    "run", "--rm", "--add-host=host.docker.internal:host-gateway",
    "-e", "NODE_NO_WARNINGS=1", "-e", "OMEGA_NO_UPDATE_CHECK=1",
    "-e", "OMEGA_MODEL_BASE_URL=http://host.docker.internal:11434/v1", "-e", `OMEGA_MODEL=${ollamaModel}`, "-e", "OMEGA_MODEL_API_KEY=ollama",
    "-v", `${work}:/work`, "-w", "/work",
    tag, "run", "--spec", "omega.agent.json", "--input", "Reply with the single word: ready", "--backend", "gateway"
  ];
  const run = docker(argv, 300_000);
  log(`${shown(argv)}\n${run.out.trim()}`);
  assert.equal(run.code, 0, run.err);
  assert.doesNotMatch(run.out, /^Echo:/m, "the reply came from the model, not the echo provider");
  assert.ok(run.out.trim().length > 0);
});

test("the page's omega web command answers on a published loopback port, and docker stop ends it with exit 0", { skip }, async () => {
  const name = `omega-docs-docker-web-${process.pid}`;
  containers.push(name);
  let argv = pageCommand(" web --host").map((word) => (word === "omega-cli" ? tag : word));
  argv = argv.map((word) => (word === "127.0.0.1:8787:8787" ? "127.0.0.1::8787" : word));
  argv = argv.flatMap((word) => (word === "--rm" ? ["-d", "--name", name] : [word]));
  const start = docker(argv);
  log(shown(argv));
  assert.equal(start.code, 0, start.err);
  const port = docker(["port", name, "8787/tcp"]).out.trim().split(":").at(-1);
  let status = 0;
  for (let attempt = 0; attempt < 60 && status !== 200; attempt += 1) {
    status = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.status, () => 0);
    if (status !== 200) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  log(`GET http://127.0.0.1:<published port>/ -> ${status}`);
  assert.equal(status, 200);
  const stopped = Date.now();
  assert.equal(docker(["stop", name]).code, 0);
  const seconds = (Date.now() - stopped) / 1000;
  const exit = docker(["inspect", "-f", "{{.State.ExitCode}}", name]).out.trim();
  log(`docker stop: exit ${exit} after ${seconds.toFixed(1)} s`);
  assert.equal(exit, "0");
  assert.ok(seconds < 9, "SIGTERM ended it before docker's 10 s timeout");
});

test("a fresh container with the same OMEGA_STORE_KEY reads the store the page's command left, and one without it is refused", { skip }, () => {
  rmSync(join(work, ".omega"), { recursive: true, force: true });
  const argv = stateCommand();
  const run = docker(argv, 300_000);
  log(`${shown(argv)}\nexit ${run.code}`);
  assert.equal(run.code, 0, run.err);
  const store = hostStore();
  assert.ok(store.startsWith("omega-encrypted-store v2 "), "the run store on the host is encrypted at rest");

  const list = (key: readonly string[]) => [
    "run", "--rm", ...key, "-e", "NODE_NO_WARNINGS=1", "-e", "OMEGA_NO_UPDATE_CHECK=1",
    "-v", `${work}:/work`, "-w", "/work", tag, "runs", "list", "--run-store", ".omega/runs.json", "--json"
  ];
  const same = list(["-e", "OMEGA_STORE_KEY"]);
  const read = docker(same);
  log(`${shown(same)}\nexit ${read.code}`);
  assert.equal(read.code, 0, read.err + read.out);
  const listed = JSON.parse(read.out) as { runs: readonly unknown[] };
  assert.equal(listed.runs.length, 1, "the second container read the run the first one saved");

  // No key in the container: it has no key file either, so the store is refused and left as it was.
  const keyless = list(["-e", "OMEGA_STORE_KEY="]);
  const refused = docker(keyless);
  log(`${shown(keyless)}\nexit ${refused.code}: ${refused.out.trim()}`);
  assert.equal(refused.code, 1);
  assert.match(refused.out, /Could not read the run store/);
  assert.equal(hostStore(), store, "the refused read changed nothing");
});
