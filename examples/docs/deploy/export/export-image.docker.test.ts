// Opt-in Docker integration, never a live-provider run. From a built checkout's root:
// OMEGA_DOCS_DOCKER=1 node --import tsx --import ./examples/docs/_shared/preload.ts --test examples/docs/deploy/export/export-image.docker.test.ts
// Exports a synthetic agent definition with `omega export --definition`, builds the exported project with
// `omega deploy build --tag`, runs the image keyless on an ephemeral loopback port with a memory cap, and
// talks to the exported entry through the served /studio/v1 API. No provider key reaches the container, so
// the export's echo default answers. Never prints the bearer token; the container is given only its digest.
// The container and both images it built are removed at the end.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const CLI = join(REPO, "packages/cli/dist/index.js");
const wanted = process.env.OMEGA_DOCS_DOCKER === "1";
const dockerUp = wanted && spawnSync("docker", ["info"], { stdio: "ignore", timeout: 10_000 }).status === 0;
const skip = !wanted ? "set OMEGA_DOCS_DOCKER=1 to export, build and run the image" : !dockerUp ? "no Docker daemon" : undefined;
const id = `${process.pid}-${randomUUID().slice(0, 8)}`;
const name = `omega-docs-export-image-${id}`;
const tag = `omega-docs-export-image:${id}`;
const runtime = `omega-docs-export-image-runtime:${id}`;
// Under the checkout, because Colima shares the home directory with its VM and not the temp dir.
let work = join(REPO, ".omega", name);
// Each flag is set before its Docker call, so cleanup also covers a call that created something and then failed.
let buildAttempted = false;
let containerAttempted = false;

/** What `omega export` writes, and nothing else. */
const EXPORTED_FILES = [".env.example", "README.md", "agent.ts", "omega.smoke.agent.json", "omega.studio.json", "skills.json"];
// Credential values by shape (provider key prefixes, bearer headers, PEM private keys, cloud key ids, token
// digests). Case-sensitive on purpose: the generated README speaks of a "bearer token" in prose.
const TOKEN_SHAPED = /(?:sk|ghp|gho|ghs|xox[abp])[-_][A-Za-z0-9]{16,}|Bearer\s+\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----|AIza[0-9A-Za-z_-]{35}|AKIA[0-9A-Z]{16}|sha256:[0-9a-f]{64}/u;
const MESSAGE = "Where is my parcel?";

function docker(args: readonly string[], timeout = 120_000) {
  const result = spawnSync("docker", args, { encoding: "utf8", timeout });
  return { code: result.status, out: result.stdout ?? "", err: result.stderr ?? "" };
}

function omega(args: readonly string[], timeout: number) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: REPO, encoding: "utf8", timeout, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1" }
  });
}

function containerLogs(): string {
  const logs = docker(["logs", "--tail", "60", name]);
  return `${logs.out}\n${logs.err}`.trim();
}

before(() => {
  if (skip !== undefined) return;
  mkdirSync(work, { recursive: true });
  // omega export refuses an output whose parents include a symbolic link.
  work = realpathSync(work);
});

after(() => {
  if (skip !== undefined) return;
  // Try every cleanup even if an earlier one fails, then report failed removals.
  const removedContainer = containerAttempted ? docker(["rm", "-f", name]) : undefined;
  const removedImages = buildAttempted ? [tag, runtime].map((image) => docker(["image", "rm", "-f", image])) : [];
  rmSync(work, { recursive: true, force: true });
  if (removedContainer) {
    assert.ok(removedContainer.code === 0 || /No such container:/i.test(removedContainer.err), removedContainer.err);
  }
  for (const removed of removedImages) assert.ok(removed.code === 0 || /No such image:/i.test(removed.err), removed.err);
  console.log("cleanup done");
});

test("an exported agent project builds with omega deploy build and answers keyless on echo in Docker", { skip }, async () => {
  // 1. A synthetic archive manifest: plain words, and a model whose provider key the container never gets.
  const definition = join(work, "omega-agent.json");
  writeFileSync(definition, JSON.stringify({
    schemaVersion: "omega-workforce-agent/v1", exportedAt: "2026-01-01T00:00:00Z",
    agent: {
      name: "Parcel Helper", role: "Delivery assistant", purpose: "Answer questions about parcels in plain words.",
      responsibilities: ["Keep answers short."], workMode: "on_demand",
      examples: [{ prompt: "Hello", response: "Hello, how can I help with your parcel?" }],
      modelId: "openai:example-model"
    }
  }));

  // 2. omega export, as a reader runs it.
  const project = join(work, "project");
  const exported = omega(["export", "--definition", definition, "--out", project, "--json"], 60_000);
  assert.equal(exported.status, 0, exported.stderr);
  const report = JSON.parse(exported.stdout) as { model: unknown; echoFallback: unknown };
  assert.equal(report.model, "echo", "with no model key the export defaults to the echo model");
  assert.equal(report.echoFallback, true);

  // 3. What the export wrote, before anything else touches the directory: no token-shaped value in any file,
  //    and .env.example names its variables with empty values.
  assert.deepEqual(readdirSync(project).sort(), EXPORTED_FILES);
  for (const file of EXPORTED_FILES) {
    assert.ok(statSync(join(project, file)).isFile(), `${file} is a regular file`);
    assert.doesNotMatch(readFileSync(join(project, file), "utf8"), TOKEN_SHAPED, `${file} holds no token-shaped value`);
  }
  const envExample = readFileSync(join(project, ".env.example"), "utf8");
  assert.equal(envExample, "OMEGA_EXPORT_MODEL=\nOPENAI_API_KEY=\n");
  assert.ok(envExample.trim().split("\n").every((line) => /^[A-Z][A-Z0-9_]*=$/u.test(line)), "names only, empty values");
  const studio = JSON.parse(readFileSync(join(project, "omega.studio.json"), "utf8")) as { entries: { id: string }[] };
  const entryId = studio.entries[0]?.id;
  assert.ok(entryId !== undefined, "the exported project has an entry");

  // 4. omega deploy build, with a unique tag and runtime image so cleanup removes only what this test made.
  buildAttempted = true;
  const build = omega(["deploy", "build", "--project", project, "--name", `export-image-${id}`, "--tag", tag, "--runtime-image", runtime], 1_800_000);
  assert.equal(build.status, 0, build.stderr?.slice(-4000));

  // 5. Run it keyless: no provider key, a loopback ephemeral port, a memory cap, and only the token's digest.
  const token = randomBytes(32).toString("base64url");
  const digest = `sha256:${createHash("sha256").update(token).digest("hex")}`;
  containerAttempted = true;
  const started = docker([
    "run", "-d", "--name", name, "--stop-timeout", "30", "--memory", "1g", "--memory-swap", "1g",
    "-p", "127.0.0.1::8080", "-e", `OMEGA_SERVE_TOKEN=${digest}`, tag
  ]);
  assert.equal(started.code, 0, started.err);
  const published = docker(["port", name, "8080/tcp"]);
  assert.equal(published.code, 0, published.err);
  assert.match(published.out.trim(), /^127\.0\.0\.1:\d+$/);
  const base = `http://${published.out.trim()}`;

  // 6. GET /health answers 200.
  let health = 0;
  for (let attempt = 0; attempt < 120 && health !== 200; attempt += 1) {
    health = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) })
      .then(async (response) => { await response.arrayBuffer(); return response.status; }, () => 0);
    if (health !== 200) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  console.log(`health ${health}`);
  assert.equal(health, 200, containerLogs());

  // 7. One run on the exported entry through the served /studio/v1 API, as the export's own serve test does:
  //    a thread on the entry, one chat message, then the transcript.
  const unauthed = await fetch(`${base}/studio/v1/threads`, { signal: AbortSignal.timeout(5000) });
  await unauthed.arrayBuffer();
  assert.equal(unauthed.status, 401);
  const call = async (method: string, route: string, body?: unknown): Promise<Record<string, unknown>> => {
    const response = await fetch(`${base}${route}`, {
      method, signal: AbortSignal.timeout(60_000),
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const text = await response.text();
    assert.ok(response.status < 300, `${method} ${route} answered ${response.status}: ${text.slice(0, 2000)}\n${containerLogs()}`);
    return JSON.parse(text) as Record<string, unknown>;
  };
  const thread = await call("POST", "/studio/v1/threads", { entryId });
  const threadId = encodeURIComponent(String(thread.id));
  const reply = await call("POST", `/studio/v1/threads/${threadId}/chat/messages`, { message: MESSAGE });
  console.log(`run ${String(reply.status)}`);
  assert.equal(reply.status, "succeeded", containerLogs());
  const chat = await call("GET", `/studio/v1/threads/${threadId}/chat`);
  const transcript = chat.transcript as { role: string; text: string }[];
  const answer = transcript.find((message) => message.role === "agent")?.text ?? "";
  console.log(`agent ${answer}`);
  assert.ok(answer.includes(`Echo: ${MESSAGE}`), `the echo model answered: ${JSON.stringify(transcript)}`);
  assert.equal(containerLogs().includes(token), false, "the container never saw the bearer token");

  assert.equal(docker(["stop", "--time", "30", name]).code, 0);
  assert.equal(docker(["inspect", "-f", "{{.State.ExitCode}}", name]).out.trim(), "0");
});
