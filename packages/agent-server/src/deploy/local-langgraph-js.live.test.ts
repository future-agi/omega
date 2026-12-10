// An unmodified LangGraph.js project on a real Docker (run with OMEGA_LIVE_DOCKER=1; OMEGA_EVIDENCE_DIR receives what it saw).
// The fixture (fixtures/langgraph-js-two-node) is a root langgraph.json, a package.json with its npm lockfile and a two-node
// TypeScript graph with no Omega import. It builds a runtime from this workspace into its own tag, deploys the fixture through the
// real CLI, and asks the LangGraph routes for a stateless run and two runs on one thread. The same project then deploys as a
// staging and a production environment, and status lists both. Every deployment is torn down and the runtime it built is removed.

import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnDocker } from "./docker-runner.js";
import { DEFAULT_BASE_IMAGE } from "./dockerfile.js";
import { buildRuntimeImage } from "./runtime-image.js";
import { runtimeSource } from "./runtime-source.js";

const LIVE = process.env.OMEGA_LIVE_DOCKER === "1";
const EVIDENCE = process.env.OMEGA_EVIDENCE_DIR;
const PREFIX = "lgjslive";
const RUNTIME = "lgjslive-runtime:local";
const FIXTURE = fileURLToPath(new URL("../../fixtures/langgraph-js-two-node", import.meta.url));
const docker = spawnDocker();
const exec = promisify(execFile);
const source = runtimeSource();
if (source.kind !== "checkout") throw new Error("the live LangGraph.js test runs in an Omega checkout");
const cli = path.join(source.root, "packages", "cli", "dist", "index.js");
let work: string;
let project: string;
const torn: string[][] = [];

async function evidence(name: string, value: unknown): Promise<void> {
  if (EVIDENCE === undefined) return;
  await mkdir(EVIDENCE, { recursive: true });
  await writeFile(path.join(EVIDENCE, name), typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
}

async function omega(args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await exec(process.execPath, [cli, ...args], { cwd: project, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, CI: "true" } });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof failed.code === "number" ? failed.code : 1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
  }
}

interface Deployed { readonly name: string; readonly url: string; readonly tokenFile: string; readonly revision: number }

async function deploy(extra: readonly string[]): Promise<Deployed> {
  const args = ["deploy", "--local-docker", "--project", project, "--prefix", PREFIX, "--runtime-image", RUNTIME, "--timeout", "300", "--json", ...extra];
  torn.push(["deploy", "teardown", "--local-docker", "--project", project, "--prefix", PREFIX, "--yes", ...extra]);
  const result = await omega(args);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  return JSON.parse(result.stdout) as Deployed;
}

async function call(deployed: Deployed, method: string, route: string, body?: unknown): Promise<{ status: number; value: any }> {
  const token = (await readFile(deployed.tokenFile, "utf8")).trim();
  const response = await fetch(`${deployed.url}${route}`, {
    method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { status: response.status, value: await response.json() };
}

const said = (value: any) => (value.messages as Array<{ type: string; content: string }>).map(({ type, content }) => `${type}: ${content}`);
const ask = (content: string) => ({ assistant_id: "agent", input: { messages: [{ role: "user", content }] } });

describe.skipIf(!LIVE)("an unmodified LangGraph.js project on local Docker", () => {
  beforeAll(async () => {
    work = await mkdtemp(path.join(tmpdir(), "omega-lgjs-live-"));
    project = path.join(work, "langgraph-js-two-node");
    await cp(FIXTURE, project, { recursive: true });
    await buildRuntimeImage({ docker, image: RUNTIME, baseImage: DEFAULT_BASE_IMAGE, workspaceRoot: source.root, because: "requested" });
  }, 1_800_000);

  afterAll(async () => {
    for (const args of torn.reverse()) await omega(args);
    const left = await docker(["ps", "-a", "--filter", `label=org.omega.deploy.prefix=${PREFIX}`, "--format", "{{.Names}}"]).catch(() => ({ stdout: "" }));
    await evidence("teardown.json", { containersLeft: left.stdout.split("\n").filter((line) => line.trim() !== "") });
    await docker(["image", "rm", "-f", RUNTIME]).catch(() => undefined);
    await rm(work, { recursive: true, force: true });
  }, 600_000);

  it("deploys it and answers LangGraph runs with the graph's channel values", async () => {
    const deployed = await deploy(["--name", "lgjs"]);
    await evidence("deploy.json", deployed);
    expect((await call(deployed, "GET", "/health")).status).toBe(200);

    const stateless = await call(deployed, "POST", "/runs/wait", ask("hello"));
    expect(stateless.status).toBe(200);
    expect(said(stateless.value)).toEqual(["human: hello", "ai: drafted a reply to 1 message(s)", "ai: finished"]);

    const thread = await call(deployed, "POST", "/threads", {});
    const route = `/threads/${thread.value.thread_id as string}/runs/wait`;
    const first = await call(deployed, "POST", route, ask("first"));
    const second = await call(deployed, "POST", route, ask("second"));
    expect(said(first.value)).toEqual(["human: first", "ai: drafted a reply to 1 message(s)", "ai: finished"]);
    expect(said(second.value)).toEqual([...said(first.value), "human: second", "ai: drafted a reply to 4 message(s)", "ai: finished"]);
    await evidence("runs.json", { stateless: stateless.value, first: first.value, second: second.value });
  }, 1_800_000);

  it("deploys it as a staging and a production environment that status lists", async () => {
    const staging = await deploy(["--name", "lgjs", "--env-name", "staging"]);
    const production = await deploy(["--name", "lgjs", "--env-name", "production"]);
    expect([staging.name, production.name]).toEqual(["lgjs-staging", "lgjs-production"]);
    expect([staging.revision, production.revision]).toEqual([1, 1]);
    expect(staging.tokenFile).not.toBe(production.tokenFile);
    expect(said((await call(staging, "POST", "/runs/wait", ask("hi"))).value)).toEqual(["human: hi", "ai: drafted a reply to 1 message(s)", "ai: finished"]);

    const status = await omega(["deploy", "status", "--local-docker", "--project", project, "--prefix", PREFIX, "--name", "lgjs", "--json"]);
    await evidence("status.json", status.stdout);
    expect(status.code).toBe(0);
    const environments = (JSON.parse(status.stdout) as { environments: Array<{ environment: string; name: string; revision: number }> }).environments;
    expect(environments.map(({ environment, name, revision }) => [environment, name, revision])).toEqual([["production", "lgjs-production", 1], ["staging", "lgjs-staging", 1]]);
  }, 1_800_000);
});
