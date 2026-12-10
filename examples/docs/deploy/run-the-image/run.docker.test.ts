// Opt-in Docker integration, never a live-provider run. From a built checkout's root:
// OMEGA_DOCS_DOCKER=1 node --import tsx --import ./examples/docs/_shared/preload.ts --test examples/docs/deploy/run-the-image/run.docker.test.ts
// Builds the existing echo fixture with `omega deploy build --tag`, then exercises the page's
// docker run with an ephemeral loopback port and fresh volume. Never prints the bearer token.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const wanted = process.env.OMEGA_DOCS_DOCKER === "1";
const dockerUp = wanted && spawnSync("docker", ["info"], { stdio: "ignore", timeout: 10_000 }).status === 0;
// Opting in with OMEGA_DOCS_DOCKER=1 and no working Docker fails the run instead of skipping it.
const skip = !wanted ? "set OMEGA_DOCS_DOCKER=1 to build and run the image" : undefined;
const id = `${process.pid}-${randomUUID().slice(0, 8)}`;
const name = `omega-docs-run-image-${id}`;
const tag = `omega-docs-run-image:${id}`;
const runtime = `omega-docs-run-image-runtime:${id}`;
const volume = `${name}-data`;
const work = join(REPO, ".omega", name);
// Each flag is set before its Docker call, so cleanup also covers a call that created something and then failed.
let buildAttempted = false;
let volumeAttempted = false;
let containerAttempted = false;

function docker(args: readonly string[], timeout = 120_000) {
  const result = spawnSync("docker", args, { encoding: "utf8", timeout });
  return { code: result.status, out: result.stdout ?? "", err: result.stderr ?? "" };
}

// Step 1 of the page: `omega serve token --file <path>` prints only the digest (the bearer token stays in the file).
// That step 1 names this verb is checked by packages/cli/src/serve-token-command.test.ts, which always runs.
function tokenDigest(file: string): string {
  const run = spawnSync(process.execPath, [join(REPO, "packages/cli/dist/index.js"), "serve", "token", "--file", file], {
    cwd: REPO, encoding: "utf8", timeout: 60_000, env: { ...process.env, OMEGA_NO_UPDATE_CHECK: "1" }
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

function pageFence(marker: string, language: string): string {
  const page =
    readFileSync(join(REPO, "docs/public-docs/deploy/run-the-image.md"), "utf8") +
    "\n" +
    readFileSync(join(REPO, "docs/public-docs/deploy/run-the-image-runtimes.md"), "utf8");
  const fences = [...page.matchAll(new RegExp("```" + language + "[^\\n]*\\n([\\s\\S]*?)```", "g"))];
  const body = fences.find((match) => match[1]!.includes(marker))?.[1];
  assert.ok(body !== undefined, `the page has a ${language} fence containing ${marker}`);
  return body;
}

before(() => {
  if (skip !== undefined) return;
  assert.ok(dockerUp, "OMEGA_DOCS_DOCKER=1 is set but `docker info` failed: no working Docker daemon");
  mkdirSync(work, { recursive: true });
  const project = join(work, "support-bot");
  cpSync(join(REPO, "examples/docs/deploy/omega-deploy/support-bot"), project, { recursive: true });
  buildAttempted = true;
  const build = spawnSync(process.execPath, [
    join(REPO, "packages/cli/dist/index.js"), "deploy", "build", "--project", project,
    "--name", `run-image-${id}`, "--tag", tag, "--runtime-image", runtime
  ], {
    cwd: REPO, encoding: "utf8", timeout: 1_800_000, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, OMEGA_NO_UPDATE_CHECK: "1" }
  });
  assert.equal(build.status, 0, build.stderr?.slice(-4000));
  volumeAttempted = true;
  const created = docker(["volume", "create", volume]);
  assert.equal(created.code, 0, created.err);
});

after(() => {
  if (skip !== undefined) return;
  // Try every cleanup even if an earlier one fails, then report failed removals.
  const removedContainer = containerAttempted ? docker(["rm", "-f", name]) : undefined;
  const removedVolume = volumeAttempted ? docker(["volume", "rm", volume]) : undefined;
  const removedImages = buildAttempted ? [tag, runtime].map((image) => docker(["image", "rm", "-f", image])) : [];
  rmSync(work, { recursive: true, force: true });
  if (removedContainer) {
    assert.ok(removedContainer.code === 0 || /No such container:/i.test(removedContainer.err), removedContainer.err);
  }
  if (removedVolume) assert.ok(removedVolume.code === 0 || /no such volume/i.test(removedVolume.err), removedVolume.err);
  for (const removed of removedImages) assert.ok(removed.code === 0 || /No such image:/i.test(removed.err), removed.err);
  console.log("cleanup done");
});

test("the built image serves health and enforces the digest token with persistent /data", { skip }, async () => {
  const tokenFile = join(work, "token");
  const digest = tokenDigest(tokenFile);
  assert.match(digest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(tokenDigest(tokenFile), digest, "a repeated setup preserves the token");
  assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
  const token = readFileSync(tokenFile, "utf8").trim();

  // As in the existing Docker docs test, run the page's argv with only resource/port substitutions.
  const line = pageFence("docker run -d", "bash").replace(/\\\n\s*/g, " ").trim();
  assert.ok(!line.includes("\n"), "the fence contains one docker run");
  const words = [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]!);
  assert.equal(words.shift(), "docker");
  const substitutions: Record<string, string> = {
    "support-bot": name,
    "support-bot:1.0": tag,
    "support-data:/data": `${volume}:/data`,
    "127.0.0.1:8080:8080": "127.0.0.1::8080",
    "OMEGA_SERVE_TOKEN=$TOKEN_DIGEST": `OMEGA_SERVE_TOKEN=${digest}`
  };
  const argv = words.map((word) => substitutions[word] ?? word);
  assert.ok(argv.includes(`OMEGA_SERVE_TOKEN=${digest}`));
  assert.ok(argv.includes(`${volume}:/data`));
  assert.ok(argv.includes("127.0.0.1::8080"));
  // Docker can create the container before failing during startup; always attempt its removal.
  containerAttempted = true;
  const started = docker(argv);
  assert.equal(started.code, 0, started.err);
  const published = docker(["port", name, "8080/tcp"]);
  assert.equal(published.code, 0, published.err);
  assert.match(published.out.trim(), /^127\.0\.0\.1:\d+$/);
  const base = `http://${published.out.trim()}`;
  let health = 0;
  for (let attempt = 0; attempt < 120 && health !== 200; attempt += 1) {
    health = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) })
      .then(async (response) => { await response.arrayBuffer(); return response.status; }, () => 0);
    if (health !== 200) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  console.log(`health ${health}`);
  assert.equal(health, 200);
  const authed = await fetch(`${base}/studio/v1/entries`, {
    headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000)
  });
  await authed.arrayBuffer();
  console.log(`authed ${authed.status}`);
  assert.equal(authed.status, 200);
  const unauthed = await fetch(`${base}/studio/v1/entries`, { signal: AbortSignal.timeout(5000) });
  await unauthed.arrayBuffer();
  console.log(`unauthed ${unauthed.status}`);
  assert.equal(unauthed.status, 401);
  assert.equal(docker(["exec", name, "test", "-f", "/data/studio.sqlite"]).code, 0);
  assert.equal(docker(["stop", "--time", "30", name]).code, 0);
  assert.equal(docker(["inspect", "-f", "{{.State.ExitCode}}", name]).out.trim(), "0");
});

test("the adaptation manifests retain the serving contract (static checks, no cluster deployment)", () => {
  const k8s = pageFence("kind: Deployment", "yaml");
  for (const required of ["replicas: 1", "type: Recreate", "terminationGracePeriodSeconds: 30",
    "containerPort: 8080", "mountPath: /data", "persistentVolumeClaim:", "secretKeyRef:",
    "readinessProbe:", "livenessProbe:", "fsGroup: 1000"]) assert.ok(k8s.includes(required), required);
  assert.equal((k8s.match(/path: \/health/g) ?? []).length, 2);
  const ecs = pageFence("AWS::ECS::TaskDefinition", "yaml");
  for (const required of ["ContainerPort: 8080", "ContainerPath: /data", "EFSVolumeConfiguration:",
    "Secrets:", "Name: OMEGA_SERVE_TOKEN", "ValueFrom:", "StopTimeout: 30", "CpuArchitecture:",
    "TransitEncryption: ENABLED"]) assert.ok(ecs.includes(required), required);
});
