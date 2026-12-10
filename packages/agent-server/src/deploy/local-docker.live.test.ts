// The local Docker deployer against a real Docker (run with OMEGA_LIVE_DOCKER=1; DOCKER_HOST or
// DOCKER_CONTEXT pick the daemon). It builds the runtime image from this workspace when it is missing, then
// deploys the fixture project, runs it through the served API, redeploys while a run is in flight (the run
// waits until the old revision drains, so the drain is what it finishes in), deploys a revision that cannot
// start (and gets the previous one back), and tears everything down. Leftovers are looked for on every image
// of the host, intermediate ones included, by this deployment's labels and by the name stamped into an
// image's environment, so an image that lost its labels still counts.

import { createHash } from "node:crypto";
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serveTokenDigest } from "../serve/token.js";
import { spawnDocker } from "./docker-runner.js";
import { deployLocalDocker, type LocalDeployment } from "./local-docker.js";
import { teardownLocalDocker } from "./local-docker-ops.js";
import { LocalDeployError, readLocalRecord } from "./local-record.js";

const LIVE = process.env.OMEGA_LIVE_DOCKER === "1";
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const PREFIX = "sdtest";
const NAME = "serve-fixture-live";
const docker = spawnDocker();
let root: string;

/** `image-all` lists every image, intermediate ones the classic builder makes included; `dangling` the untagged leftovers. */
async function labelled(kind: "container" | "image" | "image-all" | "dangling" | "volume"): Promise<string[]> {
  const args = {
    container: ["container", "ls", "--all"], image: ["image", "ls"], "image-all": ["image", "ls", "--all"],
    dangling: ["image", "ls", "--filter", "dangling=true"], volume: ["volume", "ls"]
  }[kind];
  const format = kind === "volume" ? "{{.Name}}" : kind === "container" ? "{{.Names}}" : "{{.Repository}}:{{.Tag}}";
  const result = await docker([...args, "--filter", `label=org.omega.deploy.prefix=${PREFIX}`, "--format", format]);
  return result.stdout.split("\n").filter((line) => line.trim() !== "");
}

interface ImageFacts { readonly id: string; readonly tags: readonly string[]; readonly env: readonly string[]; readonly labels: Readonly<Record<string, string>> }

/** Every image on the host (intermediate ones included) that belongs to this test's deployment. */
async function deploymentImages(): Promise<ImageFacts[]> {
  const ids = (await docker(["image", "ls", "--all", "--quiet", "--no-trunc"])).stdout.split("\n").filter((line) => line.trim() !== "");
  if (ids.length === 0) return [];
  // Plain JSON, not a --format template: Docker 29 fails a template reading .Config.Labels on an image without
  // labels, and an image that lost its labels is the one the OMEGA_DEPLOY_NAME match is here for. An image
  // another process removes meanwhile makes inspect exit 1; the others are still printed. Fifty at a time keeps
  // each answer (about 3 KB an image) well under the runner's output cap.
  const unique = [...new Set(ids)];
  const images: Array<{ Id: string; RepoTags?: string[] | null; Config?: { Env?: string[] | null; Labels?: Record<string, string> | null } | null }> = [];
  for (let at = 0; at < unique.length; at += 50) {
    images.push(...JSON.parse((await docker(["image", "inspect", ...unique.slice(at, at + 50)])).stdout.trim() || "[]") as typeof images);
  }
  return images.map((image) => ({ id: image.Id, tags: image.RepoTags ?? [], env: image.Config?.Env ?? [], labels: image.Config?.Labels ?? {} }))
    .filter((image) => image.labels["org.omega.deploy.prefix"] === PREFIX || image.env.includes(`OMEGA_DEPLOY_NAME=${NAME}`));
}

/** The first object inside `value` that has `key`. */
function withKey(value: unknown, key: string): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object") return undefined;
  if (!Array.isArray(value) && key in value) return value as Record<string, unknown>;
  for (const item of Array.isArray(value) ? value : Object.values(value)) {
    const found = withKey(item, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

describe.skipIf(!LIVE)("omega deploy --local-docker on a real Docker", () => {
  let first: LocalDeployment;
  let greetRunId: string;

  beforeAll(async () => {
    root = path.join(await mkdtemp(path.join(tmpdir(), "omega-live-deploy-")), "project");
    await cp(FIXTURE, root, { recursive: true });
    await writeFile(path.join(root, ".env"), "SERVE_FIXTURE_SECRET=never-bundled\n");
    await mkdir(path.join(root, "node_modules", "junk"), { recursive: true });
    await writeFile(path.join(root, "node_modules", "junk", "index.js"), "x");
  }, 60_000);

  afterAll(async () => {
    await teardownLocalDocker({ projectRoot: root, name: NAME, prefix: PREFIX, docker }).catch(() => undefined);
    await rm(path.dirname(root), { recursive: true, force: true });
  }, 120_000);

  it("deploys revision 1: healthy, token required, settings and secrets in, secret files and the server token out", async () => {
    first = await deployLocalDocker({
      projectPath: root, name: NAME, prefix: PREFIX, docker, secrets: { SERVE_FIXTURE_SECRET: "from-the-shell" },
      env: { SERVE_FIXTURE_GREETING: "live-1", SERVE_FIXTURE_WAIT_FOR_DRAIN: "http://127.0.0.1:8080/health" }
    });
    expect(first).toMatchObject({ revision: 1, previousRevision: null, url: `http://127.0.0.1:${first.port}` });
    expect(first.bundle.excluded.map((item) => item.path)).toEqual([".env", ".omega/", "node_modules/"]);
    expect(first.entries.map((entry) => `${entry.id}:${entry.status}`)).toEqual(["greet:ready", "env-probe:ready", "wait:ready"]);
    // CLI-18: the Studio link is the bare page; the token stays in the token file.
    expect(first.studioUrl).toBe(`${first.url}/`);
    const health = await (await fetch(`${first.url}/health`)).json();
    expect(health).toEqual({ status: "ok", worker: "ready", deployment: { name: NAME, revision: 1 } });
    expect((await fetch(`${first.url}/studio/v1/runs`)).status).toBe(401);
    const token = (await readFile(first.tokenFile, "utf8")).trim();
    const client = new StudioClient({ baseUrl: first.url, token });
    const greet = await client.run({ entry: "greet", input: "Ada" });
    expect(JSON.stringify(greet.output)).toContain("Hello, Ada");
    greetRunId = greet.id;
    const probe = withKey((await client.run({ entry: "env-probe", input: {} })).steps, "serverTokenInProc");
    expect(probe).toMatchObject({ greeting: "live-1", secretSet: true, serverTokenVisible: false });
    // Every process's starting environment in the container (the server's, PID 1, included) holds the
    // token's digest at most, never the token: the probe reads them all, and finds the digest in PID 1's.
    const inProc = probe!.serverTokenInProc as Array<{ pid: number; isDigest: boolean; sha256: string }>;
    expect(inProc.map((item) => item.pid)).toContain(1);
    expect(inProc.every((item) => item.isDigest)).toBe(true);
    expect(inProc.map((item) => item.sha256)).not.toContain(sha256(token));
    expect(inProc.map((item) => item.sha256)).toContain(sha256(serveTokenDigest(token)));
    const listing = await docker(["exec", first.container, "ls", "-A", "/srv/omega/app"]);
    expect(listing.stdout.split("\n").filter(Boolean).sort()).toEqual(["entries", "omega.studio.json"]);
  }, 900_000);

  it("redeploys as revision 2 on the same port and volume, letting the in-flight run finish during the drain", async () => {
    const token = (await readFile(first.tokenFile, "utf8")).trim();
    const client = new StudioClient({ baseUrl: first.url, token });
    // The run waits until revision 1 reports "draining", then 1.5 s more: it is in flight when the stop begins.
    const inFlight = await client.run({ entry: "wait", input: {} }, { background: true });
    expect(inFlight.status).toBe("running");
    const lines: string[] = [];
    const second = await deployLocalDocker({
      projectPath: root, name: NAME, prefix: PREFIX, env: { SERVE_FIXTURE_GREETING: "live-2" }, docker, log: (line) => { lines.push(line); }
    });
    expect(second).toMatchObject({ revision: 2, previousRevision: 1, port: first.port, volume: first.volume });
    expect(lines.some((line) => line.startsWith("Stopping revision 1"))).toBe(true);
    const finished = await client.getRun(inFlight.id);
    expect(finished.status).toBe("succeeded");
    expect(withKey(finished.steps, "sawDrain")).toMatchObject({ sawDrain: true });
    expect(JSON.stringify((await client.getRun(greetRunId)).output)).toContain("Hello, Ada");
    const probe = await client.run({ entry: "env-probe", input: {} });
    expect(JSON.stringify(probe.steps)).toContain('"greeting":"live-2"');
    expect(await labelled("container")).toEqual([`${PREFIX}-${NAME}-r2`]);
  }, 900_000);

  it("keeps revision 2 serving when revision 3 cannot start", async () => {
    await appendFile(path.join(root, "entries", "greet.ts"), "\nprocess.exit(3);\n");
    const failed = deployLocalDocker({ projectPath: root, name: NAME, prefix: PREFIX, docker, healthTimeoutMs: 90_000 });
    await expect(failed).rejects.toBeInstanceOf(LocalDeployError);
    await expect(failed).rejects.toThrow("Revision 2 is serving again");
    const health = await (await fetch(`${first.url}/health`)).json();
    expect(health.deployment).toEqual({ name: NAME, revision: 2 });
    const record = readLocalRecord(root, NAME)!;
    expect(record.current).toBe(2);
    expect(record.revisions.map((item) => `r${item.revision}:${item.status}`)).toEqual(["r1:replaced", "r2:live", "r3:failed"]);
    // Only the live revision and the one it replaced keep images, and nothing untagged is left behind.
    expect((await labelled("image")).sort()).toEqual([`${PREFIX}-${NAME}:r1`, `${PREFIX}-${NAME}:r2`]);
    expect(await labelled("dangling")).toEqual([]);
    // Intermediate images included, only revisions 1 and 2 have any: nothing of the failed revision 3 is left.
    const revisions = new Set((await deploymentImages()).map((image) => image.labels["org.omega.deploy.revision"] ?? "unlabelled"));
    expect([...revisions].sort()).toEqual(["1", "2"]);
  }, 900_000);

  it("tears down every container, image and volume it made", async () => {
    const report = await teardownLocalDocker({ projectRoot: root, name: NAME, docker });
    expect(report.containers).toEqual([`${PREFIX}-${NAME}-r2`]);
    expect(report.volumes).toEqual([`${PREFIX}-${NAME}-data`]);
    expect(await labelled("container")).toEqual([]);
    expect(await labelled("image-all")).toEqual([]);
    expect(await deploymentImages()).toEqual([]);
    expect(await labelled("volume")).toEqual([]);
    expect(readLocalRecord(root, NAME)).toBeUndefined();
    await expect(fetch(`${first.url}/health`, { signal: AbortSignal.timeout(3_000) })).rejects.toThrow();
  }, 300_000);
});
