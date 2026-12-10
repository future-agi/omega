import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalEnvSetSettingsMalformed, readLocalRecord, ReleaseCommandFailed, type LocalDeploymentRecord } from "@omega/agent-server";
import { deployCommand, parseDeployArgs, type DeployCommandIo } from "./deploy-command.js";

import type { WatchLocalDeployOptions } from "./deploy-watch.js";

const docker = vi.hoisted(() => ({ deploy: vi.fn(), status: vi.fn(), list: vi.fn(), teardown: vi.fn(), logs: vi.fn(), rollback: vi.fn(), env: vi.fn() }));
const watch = vi.hoisted(() => vi.fn());
vi.mock("./deploy-watch.js", () => ({ watchLocalDeploy: watch }));
vi.mock("@omega/agent-server", async (original) => ({ ...await original<typeof import("@omega/agent-server")>(),
  deployLocalDocker: docker.deploy, localDockerStatus: docker.status, localDockerList: docker.list, teardownLocalDocker: docker.teardown,
  localDockerLogs: docker.logs, rollbackLocalDocker: docker.rollback, changeLocalDockerEnv: docker.env }));
const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
let root: string;
const PREFIX = "omega-deploy";
const healthy = (record: LocalDeploymentRecord) => ({ record, state: "running", health: { status: 200, body: {} }, url: `http://127.0.0.1:${record.port}` });

beforeEach(async () => {
  vi.resetAllMocks();
  root = await mkdtemp(path.join(tmpdir(), "omega-cli-environments-"));
  docker.status.mockImplementation(({ projectRoot, name }) => {
    const record = readLocalRecord(projectRoot, name);
    return record === undefined ? undefined : healthy(record);
  });
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected fetch"); }));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

async function record(environment: string | undefined, port = 4500, base = "api") {
  const identity = environment === undefined ? {} : { environment, environmentOf: base };
  const name = environment === undefined ? base : `${base}-${environment}`;
  const item = { schema: "omega-local-deployment/1", name, prefix: PREFIX, port, ...identity, volume: `${PREFIX}-${name}-data`, studio: false, current: 1,
    revisions: [{ revision: 1, container: `${PREFIX}-${name}-r1`, image: `${PREFIX}-${name}:r1`, status: "live", environment: { env: { FEATURE: "sample" }, secrets: [] }, bundleSha256: "sample", contentSha256: "sample", createdAt: "2026-10-01T00:00:00Z" }] } satisfies LocalDeploymentRecord;
  const directory = path.join(root, ".omega", "deploy", "local", name);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "deployment.json"), JSON.stringify(item));
  return item;
}

async function run(args: readonly string[], options: Partial<Pick<DeployCommandIo, "dockerMissing">> = {}) {
  const out: string[] = [], err: string[] = [];
  const io: DeployCommandIo = { print: (line) => out.push(line), printError: (line) => err.push(line), env: {}, ...options };
  const code = await deployCommand([...args, "--local-docker", "--project", root], io);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

it("validates the 40-character key boundary and counts both selector lengths", () => {
  const valid = ["--local-docker", "--env-name", "staging", "--name", "a".repeat(32)];
  expect(parseDeployArgs(valid, root, {}).envName).toBe("staging");
  expect(() => parseDeployArgs([...valid.slice(0, -1), "a".repeat(33)], root, {})).toThrow(/33.*7.*40.*shorter --name/);
});

it("refuses environment selectors on remote, bundle, GitHub and pull commands", async () => {
  const selector = ["--env-name=staging"];
  for (const remote of [["--control-plane", "https://example.test"], ["--target", "remote"], ["--region", "eu"], ["--platform"]]) {
    expect(() => parseDeployArgs([...remote, ...selector], root, {})).toThrow(/remove --env-name and use a separate --name/);
  }
  for (const verb of [["bundle"], ["env", "pull"], ["github", "status"], ["previews"]]) {
    const result = await run([...verb, ...selector]);
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("Remove --env-name");
  }
  expect(() => parseDeployArgs(["--local-docker", "--env-name=STAGING"], root, {})).toThrow(/starts?|starting with a letter/);
  expect(() => parseDeployArgs(["--local-docker", ...selector, "--env", "OMEGA_DEPLOY_ENV=production"], root, {})).toThrow(/owned by the local deployment/);
});

it("lists the base's environments in order in text and JSON and checks all their health", async () => {
  const production = await record("production", 4501), staging = await record("staging", 4502);
  await record("staging", 4503, "api-tools");
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ name: "api" }));
  const text = await run(["status"]);
  expect(text).toEqual({ code: 0, err: "", out: "Environments of api:\n  production  api-production  revision 1  live  http://127.0.0.1:4501\n  staging  api-staging  revision 1  live  http://127.0.0.1:4502" });
  docker.status.mockImplementation(({ name }) => name === staging.name ? { ...healthy(staging), state: "exited", health: null }
    : name === production.name ? healthy(production) : undefined);
  const json = await run(["status", "--name", "api", "--json"]);
  expect(json.code).toBe(1);
  expect(JSON.parse(json.out)).toEqual({ name: "api", environments: [
    { name: "api-production", environment: "production", revision: 1, state: "live", url: "http://127.0.0.1:4501" },
    { name: "api-staging", environment: "staging", revision: 1, state: "failed", url: "http://127.0.0.1:4502" }
  ] });
  const base = await record(undefined, 4500);
  docker.status.mockImplementation(({ name }) => healthy(readLocalRecord(root, name)!));
  const both = await run(["status", "--name", "api", "--json"]);
  expect(both.code).toBe(0);
  expect(JSON.parse(both.out)).toMatchObject({ record: { name: base.name }, environments: [{ environment: "production" }, { environment: "staging" }] });
});

it("keeps scoped status detailed and includes the selector in its commands", async () => {
  await record("staging");
  const args = ["status", "--name", "api", "--env-name", "staging"];
  const text = await run(args);
  expect(text.code).toBe(0);
  expect(text.out).toContain("environment: staging");
  expect(text.out).toContain(`omega deploy env list --local-docker --project ${root} --name api --env-name staging`);
  expect(text.out).not.toContain("Environments of");
  expect(JSON.parse((await run([...args, "--json"])).out)).toMatchObject({ environment: "staging", record: { name: "api-staging" } });
});

it("renders environment metadata in list and uses the effective key for a selector", async () => {
  await record("staging");
  const rows = [{ name: "api-staging", environment: "staging", revision: 1, liveRevision: 1, status: "running", url: "http://127.0.0.1:4500" },
    { name: "plain", revision: 1, liveRevision: 1, status: "running", url: "http://127.0.0.1:4501" }];
  docker.list.mockResolvedValue(rows);
  const text = await run(["list"]);
  expect(text.out).toContain("api-staging  revision 1 running, live revision 1  http://127.0.0.1:4500  environment staging");
  expect(text.out).toContain("environment -");
  expect(JSON.parse((await run(["list", "--json"])).out)).toEqual({ deployments: rows });
  await run(["list", "--name", "api", "--env-name", "staging"]);
  expect(docker.list).toHaveBeenLastCalledWith(expect.objectContaining({ name: "api-staging" }));
});

it("prints environment-safe deploy and teardown follow-up commands", async () => {
  await cp(FIXTURE, root, { recursive: true });
  const name = "api-staging", url = "http://127.0.0.1:4500";
  docker.deploy.mockResolvedValue({ name, url, revision: 1, previousRevision: null, entries: [], studioUrl: null,
    tokenFile: path.join(root, "token"), container: `${name}-r1`, image: `${name}:r1`, volume: `${name}-data` });
  const deploy = await run(["--name", "api", "--env-name", "staging"]);
  expect(deploy.code, deploy.err).toBe(0);
  expect(docker.deploy).toHaveBeenCalledWith(expect.objectContaining({ name, deploymentEnvironment: { environment: "staging", environmentOf: "api" } }));
  for (const verb of ["logs", "teardown"]) expect(deploy.out).toContain(`omega deploy ${verb} --local-docker --project ${root} --name api --env-name staging`);
  const teardown = await run(["teardown", "--name", "api", "--env-name", "staging", "--json"]);
  expect(teardown.err).toContain("--name api --env-name staging --json --yes");
  expect(docker.teardown).not.toHaveBeenCalled();
});

it("prints a rollback hint with both environment selectors after replacing a revision", async () => {
  await cp(FIXTURE, root, { recursive: true });
  const original = await record("staging");
  const updated = { ...original, current: 2, revisions: [{ ...original.revisions[0]!, status: "replaced" }, { ...original.revisions[0]!, revision: 2 }] };
  docker.deploy.mockImplementation(async () => {
    await writeFile(path.join(root, ".omega", "deploy", "local", original.name, "deployment.json"), JSON.stringify(updated));
    return { name: original.name, url: "http://127.0.0.1:4500", revision: 2, previousRevision: 1, entries: [] };
  });
  const deploy = await run(["--name", "api", "--env-name", "staging"]);
  expect(deploy.code, deploy.err).toBe(0);
  expect(deploy.out).toContain(`omega deploy rollback 1 --local-docker --project ${root} --name api --env-name staging --yes`);
});

it("refuses a teardown addressed by an environment's unscoped key", async () => {
  await record("staging");
  const result = await run(["teardown", "--name", "api-staging", "--yes"]);
  expect(result.code).not.toBe(0);
  expect(result.err).toContain("Run again with --name api --env-name staging");
  expect(docker.teardown).not.toHaveBeenCalled();
});

function deployment(name: string, revision = 1) {
  return { name, revision, previousRevision: revision === 1 ? null : revision - 1, url: "http://127.0.0.1:4500", entries: [], studioUrl: null,
    tokenFile: path.join(root, "token"), container: `${name}-r${revision}`, image: `${name}:r${revision}`, volume: `${name}-data` };
}

it("derives the same manifest base for deploy and each local management verb", async () => {
  await cp(FIXTURE, root, { recursive: true });
  const name = "serve-fixture-staging", selector = ["--env-name", "staging", "--json"];
  docker.deploy.mockImplementation(async () => {
    await record("staging", 4500, "serve-fixture");
    return deployment(name);
  });
  docker.logs.mockImplementation(async function* () { yield { kind: "end", reason: "complete" }; });
  docker.rollback.mockResolvedValue(deployment(name, 2));
  docker.env.mockResolvedValue(deployment(name, 3));
  docker.teardown.mockResolvedValue({ containers: [], images: [], volumes: [], keptData: false });
  expect((await run(selector)).code).toBe(0);
  expect(docker.deploy).toHaveBeenCalledWith(expect.objectContaining({ name, deploymentEnvironment: { environment: "staging", environmentOf: "serve-fixture" } }));
  expect((await run(["status", ...selector])).code).toBe(0);
  expect(docker.status).toHaveBeenCalledWith({ projectRoot: root, name });
  expect((await run(["logs", ...selector])).code).toBe(0);
  expect(docker.logs).toHaveBeenCalledWith(expect.objectContaining({ projectRoot: root, name }));
  expect((await run(["rollback", "1", "--yes", ...selector])).code).toBe(0);
  expect(docker.rollback).toHaveBeenCalledWith(expect.objectContaining({ projectPath: root, name }));
  expect((await run(["env", "set", "FEATURE=on", "--yes", ...selector])).code).toBe(0);
  expect(docker.env).toHaveBeenCalledWith(expect.objectContaining({ projectPath: root, name }));
  expect((await run(["teardown", "--yes", ...selector])).code).toBe(0);
  expect(docker.teardown).toHaveBeenCalledWith(expect.objectContaining({ projectRoot: root, name }));
});

it("uses the directory base for status if the manifest name is invalid", async () => {
  const base = path.basename(root).toLowerCase().replace(/[^a-z0-9]+/g, "-");
  await record("x", 4500, base);
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ name: 42 }));
  const result = await run(["status", "--env-name", "x", "--json"]);
  expect(result.code, result.err).toBe(0);
  expect(JSON.parse(result.out)).toMatchObject({ record: { name: `${base}-x` } });
});

it("uses the selected environment for the first watch deploy and its redeploy", async () => {
  await cp(FIXTURE, root, { recursive: true });
  const name = "serve-fixture-x", first = deployment(name), second = deployment(name, 2);
  docker.deploy.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  watch.mockImplementation(async ({ deploy }: WatchLocalDeployOptions) => {
    expect(await deploy()).toEqual({ ok: true, url: first.url, revision: 1 });
    expect(await deploy()).toEqual({ ok: true, url: first.url, revision: 2 });
    return 0;
  });
  const result = await run(["--watch", "--env-name", "x"]);
  expect(result.code, result.err).toBe(0);
  expect(docker.deploy).toHaveBeenCalledTimes(2);
  for (const [options] of docker.deploy.mock.calls) expect(options).toMatchObject({ name,
    deploymentEnvironment: { environment: "x", environmentOf: "serve-fixture" } });
  expect(result.out).toContain(`omega deploy logs --local-docker --project ${root} --name serve-fixture --env-name x`);
});

it("keeps both selectors and watch mode in the missing-Docker retry", async () => {
  await cp(FIXTURE, root, { recursive: true });
  const result = await run(["--watch", "--env-name", "x"], { dockerMissing: () => true });
  expect(result.code).toBe(1);
  expect(result.err).toContain(`omega deploy --local-docker --project ${root} --name serve-fixture --env-name x --watch`);
  expect(docker.deploy).not.toHaveBeenCalled();
});

it("uses the explicit base and state directory for an environment of a caller-owned image", async () => {
  await writeFile(path.join(root, "omega.studio.json"), "invalid manifest");
  const name = "api-x", imageUri = `registry.example/api@sha256:${"a".repeat(64)}`;
  docker.deploy.mockResolvedValue({ ...deployment(name), image: imageUri, source: "image" });
  const result = await run(["--image-uri", imageUri, "--name", "api", "--env-name", "x"]);
  expect(result.code, result.err).toBe(0);
  expect(docker.deploy).toHaveBeenCalledWith(expect.objectContaining({ name, imageUri, projectPath: root,
    deploymentEnvironment: { environment: "x", environmentOf: "api" } }));
  expect(result.out).toContain(`omega deploy teardown --local-docker --project ${root} --name api --env-name x`);
  expect((await run(["--image-uri", imageUri, "--env-name", "x"])).err).toContain("requires an explicit valid --name");
});

it("points release status to the environment's release log", async () => {
  const original = await record("staging");
  const failed = { ...original.revisions[0]!, revision: 2, status: "failed", failure: "release command exit 3", createdAt: "2026-10-02T00:00:00Z" };
  await writeFile(path.join(root, ".omega", "deploy", "local", original.name, "deployment.json"), JSON.stringify({ ...original, revisions: [...original.revisions, failed] }));
  const result = await run(["status", "--name", "api", "--env-name", "staging"]);
  expect(result.out).toContain(`See: omega deploy logs --local-docker --project ${root} --name api --env-name staging --release`);
});

it("scopes release failure logs and retry commands to the selected environment", async () => {
  await cp(FIXTURE, root, { recursive: true });
  docker.deploy.mockRejectedValue(new ReleaseCommandFailed("Release command exited 3", {
    name: "serve-fixture-staging", revision: 2, image: "test:r2", exitCode: 3, timeoutS: 300, command: "exit 3", output: ["sample output"]
  }));
  const result = await run(["--env-name", "staging", "--release-command", "exit 3"]);
  expect(result.code).toBe(1);
  expect(result.err).toContain(`omega deploy logs --local-docker --project ${root} --name serve-fixture --env-name staging --release`);
  // An exit failure's retry holds the placeholder, never the command that failed (deploy-release.ts fixLines, Round 12 S6), scoped to staging.
  expect(result.err).toContain(`omega deploy --local-docker --project ${root} --name serve-fixture --env-name staging --release-command '<corrected command>'`);
  expect(result.err).not.toContain("--release-command 'exit 3'");
});

it("scopes settings recovery to the environment whose record failed", async () => {
  await cp(FIXTURE, root, { recursive: true });
  docker.deploy.mockRejectedValue(new LocalEnvSetSettingsMalformed("serve-fixture-staging", 1));
  const result = await run(["--env-name", "staging"]);
  expect(result.code).toBe(1);
  expect(result.err).toContain(`omega deploy --local-docker --project ${root} --name serve-fixture --env-name staging --reset-settings`);
});
