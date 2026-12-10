// Deterministic orchestration/credential-storage checks, not live Docker proof. Cloud execution only.
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
import type { DockerCallOptions, DockerRunner } from "./docker-runner.js";
import { RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import * as records from "./local-record.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { mintRevisionControlCredential, REVISION_CONTROL_DIGEST_ENV, revisionControlDigest, SERVE_TOKEN_ENV } from "../serve/token.js";
import { loopbackGateFake } from "./testing/loopback-gate-fake.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn(async () => ({ status: "ok" })) }));
vi.mock("./local-images.js", () => ({
  buildProjectImage: vi.fn(async () => undefined), ensureDependencyImage: vi.fn(), projectBuildArgs: vi.fn(),
  readImageSbom: vi.fn(async () => ({ file: "/fixture/sbom.json", sha256: "a".repeat(64), runtimePackages: 1, projectPackages: 0 }))
}));
vi.mock("./local-docker-ops.js", async (original) => ({
  ...await original<typeof import("./local-docker-ops.js")>(),
  // The owner a real namespace check derives (the sha256 of the project's real path), so the container labels a run carries are the ones
  // the retired-boot reclaim proves before it stops or removes that container.
  assertLocalNamespaceOwner: vi.fn(async (_docker: unknown, root: string) => createHash("sha256").update(realpathSync(root)).digest("hex")),
  existingRevisions: vi.fn(async () => []),
  pruneUntaggedImages: vi.fn(async () => undefined)
}));

type ControlFiles = {
  controlCredentialFileOf(root: string, name: string, revision: number): string;
  writeControlCredential(root: string, name: string, revision: number, credential: string): void;
  readControlCredential(root: string, name: string, revision: number): string | undefined;
};
// Namespace feature detection lets the RED commit collect on the predecessor without these exports.
const available = records as typeof records & Partial<ControlFiles>;
function controlFiles(): ControlFiles {
  for (const name of ["controlCredentialFileOf", "writeControlCredential", "readControlCredential"] as const) {
    expect(Object.hasOwn(available, name) && typeof available[name] === "function", name).toBe(true);
  }
  return available as typeof records & ControlFiles;
}
const NAME = "fixture", OK = { code: 0, stdout: "", stderr: "" };
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
type Call = { args: string[]; options: DockerCallOptions };
type Run = Call & { id: string; credential: string | undefined; revision: number };
let temporary: string, projectSerial: number;
beforeEach(async () => {
  vi.clearAllMocks();
  await mkdir(SCRATCH, { recursive: true });
  temporary = await mkdtemp(path.join(SCRATCH, "control-credential-"));
  projectSerial = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ entries: [{ id: "greet", status: "ready", loadError: null }] }));
});
afterEach(async () => { vi.restoreAllMocks(); await rm(temporary, { recursive: true, force: true }); });

async function fixture() {
  const root = path.join(temporary, String(++projectSerial));
  await cp(FIXTURE, root, { recursive: true });
  const calls: Call[] = [], runs: Run[] = [], logs: string[] = [];
  // Each fake container keeps the labels its run/create carried, so the plain-deploy check that the record-named live container is this
  // deployment's (managed, prefix, name, owner, revision labels) sees what Docker would answer.
  const containers = new Map<string, { id: string; running: boolean; labels: Record<string, string> }>();
  const control = controlExecFake();
  const state = { contract: "7", failNextRun: false, removeNextCredential: false, deadId: "" };
  let serial = 0;
  const wrapped = control.wrap(async (args, options = {}) => {
    if (args[0] === "image" && args[1] === "inspect") return { ...OK, stdout: JSON.stringify([{ Id: "runtime", Config: {
      Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: state.contract }, Env: ["NODE_VERSION=22.23.3"],
      Entrypoint: ["omega"], Cmd: ["serve", "--project", "/srv/omega/app", "--host", "0.0.0.0", "--port", "8080",
        "--store", "/data/studio.sqlite", "--grace-ms", "20000", "--studio"]
    } }]) };
    if ((args[0] === "run" && args.includes("--detach")) || args[0] === "create") {
      if (state.failNextRun) { state.failNextRun = false; return { code: 1, stdout: "", stderr: "simulated run failure" }; }
      const id = (++serial).toString(16).padStart(64, "0");
      const label = args.find(arg => arg.startsWith(`${records.LABELS.revision}=`))!;
      const revision = Number(label.slice(label.indexOf("=") + 1));
      const credential = available.readControlCredential?.(root, NAME, revision);
      runs.push({ args: [...args], options, id, revision, credential });
      const labels = Object.fromEntries(args.flatMap((arg, i) => arg === "--label" ? [args[i + 1]!.split(/=(.*)/s).slice(0, 2)] : []));
      containers.set(args[args.indexOf("--name") + 1]!, { id, running: true, labels });
      if (state.removeNextCredential) {
        state.removeNextCredential = false;
        await rm(controlFiles().controlCredentialFileOf(root, NAME, revision));
      }
      return { ...OK, stdout: id };
    }
    const found = [...containers].find(([name, item]) => name === args.at(-1) || item.id === args.at(-1));
    if (args[0] === "container" && args[1] === "inspect") {
      if (!found) return { code: 1, stdout: "", stderr: `Error response from daemon: No such container: ${args.at(-1)!}` };
      const format = args[args.indexOf("--format") + 1]!;
      if (format === "{{json .State}}") {
        const running = found[1].running && found[1].id !== state.deadId;
        return { ...OK, stdout: JSON.stringify({
          Running: running, Status: running ? "running" : "exited", ExitCode: running ? 0 : 137,
          FinishedAt: running ? "0001-01-01T00:00:00Z" : "2026-01-01T00:00:00.000Z"
        }) };
      }
      if (format.includes(".Id")) return { ...OK, stdout: JSON.stringify({ id: found[1].id, labels: found[1].labels }) };
      if (format.includes(".State.Status")) return { ...OK, stdout: found[1].id === state.deadId ? "exited" : "running" };
      return { ...OK, stdout: String(found[1].running) };
    }
    if (args[0] === "stop" && found) found[1].running = false;
    if (args[0] === "rm" && found) containers.delete(found[0]);
    return OK;
  });
  const docker: DockerRunner = loopbackGateFake(async (args, options = {}) => { calls.push({ args: [...args], options }); return wrapped(args, options); });
  const launch = (port = 18451, extra: Partial<LocalDockerDeployOptions> & { imageUri?: string } = {}) =>
    deployLocalDocker({ projectPath: root, name: NAME, port, docker, healthTimeoutMs: 1, log: line => logs.push(line),
      ...(state.contract === "7" && !Object.hasOwn(extra, "imageUri") ? { managedRevision: {
        expectedAdmissionGeneration: records.readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0
      } } : {}), ...extra });
  return { root, calls, runs, logs, containers, control, state, launch };
}

function checkControlCalls(test: Awaited<ReturnType<typeof fixture>>) {
  const execs = test.calls.filter(call => call.args[0] === "exec");
  expect(execs.length).toBeGreaterThan(0);
  for (const call of execs) {
    expect(call.args.slice(0, 4)).toEqual(["exec", "-i", "-u", "0"]);
    expect(call.args.slice(5, 7)).toEqual(["node", "-e"]);
    expect(call.args).toHaveLength(10);
    expect(call.options.env).toBeUndefined();
    const input = JSON.parse(call.options.input!);
    const boot = test.runs.find(run => run.id === call.args[4])!;
    expect(input.credential).toBe(boot.credential);
    expect(revisionControlDigest(input.credential)).toBe(boot.options.env?.[REVISION_CONTROL_DIGEST_ENV]);
    expect(JSON.stringify(call.args)).not.toContain(input.credential);
  }
}

describe("managed revision control credentials", () => {
  it("each managed revision container gets its own control credential whose digest is passed by name only", async () => {
    controlFiles();
    const test = await fixture();
    await test.launch();
    await test.launch(18452);
    await test.launch(18452);
    test.state.failNextRun = true;
    await expect(test.launch(18452)).rejects.toThrow();
    expect(test.runs.map(run => run.revision)).toEqual([1, 2, 3, 3]);
    expect(records.readLocalRecord(test.root, NAME)?.current).toBe(3);
    expect(new Set(test.runs.map(run => run.credential)).size).toBe(4);
    for (const run of test.runs) {
      expect(run.credential).toMatch(/^revision-control-/);
      expect(run.args.filter(arg => arg === REVISION_CONTROL_DIGEST_ENV)).toHaveLength(1);
      expect(run.args[run.args.indexOf(REVISION_CONTROL_DIGEST_ENV) - 1]).toBe("--env");
      const digest = revisionControlDigest(run.credential!);
      expect(run.options.env?.[REVISION_CONTROL_DIGEST_ENV]).toBe(digest);
      expect(JSON.stringify(run.args)).not.toContain(digest);
      expect(JSON.stringify(run.args)).not.toContain(run.credential);
      expect(Object.values(run.options.env!)).not.toContain(run.credential);
      expect(run.args.flatMap((arg, index) => arg === "--publish" ? [run.args[index + 1]] : [])).toEqual([
        `127.0.0.1:${run.revision === 1 ? 18451 : 18452}:8080`
      ]);
    }
    checkControlCalls(test);
    for (const imageSource of [false, true]) {
      const legacy = await fixture();
      legacy.state.contract = "4";
      await legacy.launch(18453, imageSource ? { imageUri: `registry.example/agent@sha256:${"b".repeat(64)}` } : {});
      expect(legacy.runs).toHaveLength(1);
      expect(legacy.runs[0]!.args).not.toContain(REVISION_CONTROL_DIGEST_ENV);
      expect(legacy.runs[0]!.options.env).not.toHaveProperty(REVISION_CONTROL_DIGEST_ENV);
      expect(legacy.runs[0]!.credential).toBeUndefined();
    }
  });

  it("control calls use that revision's credential, never the serve token", async () => {
    const files = controlFiles();
    const recovered = await fixture();
    await recovered.launch();
    recovered.control.hooks.afterActivate = async () => { throw new Error("response lost"); };
    await recovered.launch(18452);
    checkControlCalls(recovered);
    const serve = (await readFile(records.tokenFileOf(recovered.root, NAME), "utf8")).trim();
    expect(recovered.calls.filter(call => call.args[0] === "exec").every(call => !call.options.input!.includes(serve))).toBe(true);
    const candidateCall = recovered.calls.find(call => call.args[0] === "exec" && call.args.at(-2) === "ready")!;
    for (const wrong of [serve, recovered.runs[0]!.credential!]) {
      const reply = await recovered.control.exec(candidateCall.args, { input: JSON.stringify({ credential: wrong }) });
      expect(JSON.parse(reply.stdout).status).toBe(401);
    }
    for (const missingPrevious of [false, true]) {
      const test = await fixture();
      await test.launch();
      const oldId = test.runs[0]!.id;
      if (missingPrevious) await rm(files.controlCredentialFileOf(test.root, NAME, 1));
      test.control.hooks.afterActivate = async id => { test.state.deadId = id; throw new Error("response lost"); };
      test.control.hooks.state = async id => { if (id !== oldId) throw new Error("candidate dead"); };
      // Without the previous credential the outcome stays unknown; with it, compensation settles the cutover.
      await expect(test.launch(18452)).rejects.toThrow(missingPrevious ? /reconcil/
        : "Revision 2 did not activate; revision 1 still serves at admission generation 3. Its candidate container was removed.");
      checkControlCalls(test);
      expect(test.containers.get("omega-deploy-fixture-r1")?.running).toBe(true);
      if (missingPrevious) {
        expect(records.readLocalRecord(test.root, NAME)?.pendingCutover).toBeDefined();
        expect(test.containers.size).toBe(2);
        expect(test.calls.some(call => call.args.at(-2) === "compensate")).toBe(false);
        await rm(files.controlCredentialFileOf(test.root, NAME, 2));
        const before = test.calls.length;
        await expect(test.launch(18453)).rejects.toThrow(/unknown|reconcil/);
        expect(test.calls.slice(before).some(call => ["exec", "rm", "stop", "start", "run"].includes(call.args[0]!))).toBe(false);
        expect(records.readLocalRecord(test.root, NAME)?.pendingCutover).toBeDefined();
      } else {
        expect(records.readLocalRecord(test.root, NAME)?.pendingCutover).toBeUndefined();
        expect(test.calls.find(call => call.args.at(-2) === "compensate")?.args[4]).toBe(oldId);
        expect(test.containers.size).toBe(1);
      }
    }
    const preAck = await fixture();
    await preAck.launch();
    const before = preAck.calls.length;
    preAck.state.removeNextCredential = true;
    await expect(preAck.launch(18452)).rejects.toThrow();
    expect(records.readLocalRecord(preAck.root, NAME)?.current).toBe(1);
    expect(preAck.containers.size).toBe(1);
    expect(preAck.calls.slice(before).some(call => ["stop", "start"].includes(call.args[0]!))).toBe(false);
  });

  it("the control credential is stored 0600 create-only and never printed", async () => {
    const files = controlFiles(), test = await fixture();
    const credential = mintRevisionControlCredential();
    expect(files.readControlCredential(test.root, NAME, 12)).toBeUndefined();
    files.writeControlCredential(test.root, NAME, 12, credential);
    const file = files.controlCredentialFileOf(test.root, NAME, 12);
    expect(file).toBe(path.join(records.recordDirectory(test.root, NAME), "control-r12.credential"));
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700);
    expect(files.readControlCredential(test.root, NAME, 12)).toBe(credential);
    expect(() => files.writeControlCredential(test.root, NAME, 12, mintRevisionControlCredential())).toThrow();
    expect(files.readControlCredential(test.root, NAME, 12)).toBe(credential);
    await writeFile(file, "invalid-fixture-credential");
    let invalid: unknown;
    try { files.readControlCredential(test.root, NAME, 12); } catch (error) { invalid = error; }
    expect(invalid).toBeInstanceOf(Error);
    expect(String(invalid)).not.toContain("invalid-fixture-credential");
    const output = await test.launch();
    test.state.failNextRun = true;
    let failure: unknown;
    try { await test.launch(18452); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error);
    const raw = test.runs[0]!.credential!;
    const serve = (await readFile(records.tokenFileOf(test.root, NAME), "utf8")).trim();
    for (const secret of [raw, serve]) {
      expect(JSON.stringify({ output, logs: test.logs, error: String(failure) })).not.toContain(secret);
      expect(await readFile(path.join(records.recordDirectory(test.root, NAME), "deployment.json"), "utf8")).not.toContain(secret);
      expect(JSON.stringify(test.calls.map(call => ({ args: call.args, env: call.options.env })))).not.toContain(secret);
    }
    expect(test.runs[0]!.options.env?.[SERVE_TOKEN_ENV]).toMatch(/^sha256:/);
  });

  it("a deploy refuses an env or secret named OMEGA_REVISION_CONTROL_DIGEST", async () => {
    for (const field of ["env", "secrets"] as const) for (const mode of ["managed", "legacy", "image"] as const) {
      const test = await fixture();
      if (mode === "legacy") test.state.contract = "4";
      await expect(test.launch(18451, {
        [field]: { [REVISION_CONTROL_DIGEST_ENV]: "fixture-injected-digest" },
        ...(mode === "image" ? { imageUri: `registry.example/agent@sha256:${"b".repeat(64)}` } : {})
      })).rejects.toThrow(/control.*digest|OMEGA_REVISION_CONTROL_DIGEST/i);
      expect(test.calls).toEqual([]);
    }
  });
});
