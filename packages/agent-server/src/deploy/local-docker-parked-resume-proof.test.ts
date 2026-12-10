// fi-sec P3-1: a deploy that finds its managed boot PARKED (renamed <container>-retired-<first 8 hex of its id> by a same-port rollback
// that died before the boot was restored) and not running resumes it, as it resumes a stopped boot that still has its own name. The
// resume first proves that boot (refuseUnprovenReuse, "resume"); the proof used to inspect the recorded container NAME, which no longer
// exists once the boot is parked, so every parked resume was refused. The parked boot is proven instead by its full Docker id (the
// record's managed containerId, the one the parked name abbreviates) and its labels (managed, owner, prefix, name, revision). A parked
// name holding a different container, a parked boot whose labels are not this deployment's, a short recorded id, and a record copied
// into another project are still refused with LiveRevisionUnproven, and nothing starts.
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployLocalDocker, LiveRevisionUnproven } from "./local-docker.js";
import type { DockerCallOptions, DockerRunner } from "./docker-runner.js";
import { RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { LABELS, readLocalRecord, writeLocalRecord } from "./local-record.js";
import { waitForHealth } from "./health-wait.js";
import { controlExecFake } from "./testing/control-exec-fake.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn(async () => ({ status: "ok" })) }));
vi.mock("./local-images.js", () => ({
  buildProjectImage: vi.fn(async () => undefined), ensureDependencyImage: vi.fn(), projectBuildArgs: vi.fn(),
  readImageSbom: vi.fn(async () => ({ file: "/fixture/sbom.json", sha256: "a".repeat(64), runtimePackages: 1, projectPackages: 0 }))
}));
vi.mock("./local-docker-ops.js", async (original) => ({
  ...await original<typeof import("./local-docker-ops.js")>(),
  // The owner a real namespace check derives: the sha256 of the project's real path.
  assertLocalNamespaceOwner: vi.fn(async (_docker: unknown, root: string) => createHash("sha256").update(realpathSync(root)).digest("hex")),
  existingRevisions: vi.fn(async () => []), pruneUntaggedImages: vi.fn(async () => undefined)
}));
const NAME = "fixture", PREFIX = "omega-deploy", FOREIGN = "postgres:16";
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
let root: string, home: string, copy: string | undefined;
let control: ReturnType<typeof controlExecFake>;
let docker: DockerRunner;
let calls: { args: string[]; env: Record<string, string> | undefined }[];
let containers: Map<string, { id: string; running: boolean; args: readonly string[]; options: DockerCallOptions }>;
let serial: number;
const ok = { code: 0, stdout: "", stderr: "" };
const ownerOf = () => createHash("sha256").update(realpathSync(root)).digest("hex");
const imageId = (ref: string) => `sha256:${createHash("sha256").update(ref).digest("hex")}`;
const labelsOf = (args: readonly string[]) => Object.fromEntries(args.flatMap((arg, i) => args[i - 1] === "--label" ? [[arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]] : []));
const imageOf = (args: readonly string[]) => args.find(arg => /^omega-deploy-fixture:r\d+$/.test(arg) || arg === FOREIGN);
/** The labels a deploy gives this deployment's revision image (bundle, revision, name, prefix, owner), from the entry that names it. */
function builtImageLabels(ref: string): Record<string, string> | undefined {
  const entry = readLocalRecord(root, NAME)?.revisions.find(item => item.image === ref && ref === `${PREFIX}-${NAME}:r${item.revision}`);
  return entry === undefined ? undefined : { [LABELS.managed]: "local-docker", [LABELS.bundle]: entry.bundleSha256, [LABELS.revision]: String(entry.revision),
    [LABELS.name]: NAME, [LABELS.prefix]: PREFIX, [LABELS.owner]: ownerOf() };
}
beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(waitForHealth).mockReset().mockResolvedValue({ status: "ok" } as never);
  await mkdir(SCRATCH, { recursive: true });
  root = await mkdtemp(path.join(SCRATCH, "parked-resume-proof-"));
  home = await mkdtemp(path.join(SCRATCH, "parked-resume-proof-home-"));
  vi.stubEnv("OMEGA_LOCAL_DEPLOY_KEY", "5".repeat(64)); vi.stubEnv("OMEGA_HOME", home);
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, { recursive: true });
  control = controlExecFake(); calls = []; containers = new Map(); serial = 0;
  docker = async (args, options) => {
    calls.push({ args: [...args], env: options?.env as Record<string, string> | undefined });
    if (args[0] === "exec") return control.exec(args, options);
    if (args[0] === "image" && args[1] === "inspect") {
      const ref = args.at(-1)!, format = args.includes("--format") ? args[args.indexOf("--format") + 1]! : "";
      const built = builtImageLabels(ref);
      if (built !== undefined && format.includes(".Config.Labels")) return { ...ok, stdout: format.includes(".Id") ? JSON.stringify({ id: imageId(ref), labels: built }) : JSON.stringify(built) };
      if (ref === FOREIGN) return { ...ok, stdout: format.includes(".Id") ? JSON.stringify({ id: imageId(ref), labels: {} }) : "{}" };
      return { ...ok, stdout: JSON.stringify([{ Id: "runtime", Config: { Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: "7" }, Env: ["NODE_VERSION=22.23.3"] } }]) };
    }
    if (args[0] === "run" && args.includes("--detach")) {
      const id = (++serial).toString(16).padStart(64, "0");
      const runOptions = { ...options };
      containers.set(args[args.indexOf("--name") + 1]!, { id, running: true, args, options: runOptions });
      control.started(args, id, runOptions);
      return { ...ok, stdout: id };
    }
    if (args[0] === "rename") {
      const from = [...containers].find(([name, item]) => name === args[1] || item.id === args[1]);
      if (from) { containers.delete(from[0]); containers.set(args[2]!, from[1]); }
      return ok;
    }
    const found = [...containers].find(([name, item]) => name === args.at(-1) || item.id === args.at(-1));
    if (args[0] === "container" && args[1] === "inspect") {
      if (!found) return { code: 1, stdout: "", stderr: "No such container" };
      const format = args[args.indexOf("--format") + 1]!, item = found[1], ref = imageOf(item.args);
      if (format === "{{json .Config.Env}}") return { ...ok, stdout: JSON.stringify(["GREETING=original", "OMEGA_SERVE_TOKEN=sha256:fixture-digest"]) };
      return { ...ok, stdout: format.includes(".Id") ? JSON.stringify({ id: item.id, image: ref === undefined ? undefined : imageId(ref), labels: labelsOf(item.args) })
        : format.includes("json .State") ? JSON.stringify({ Running: item.running, Status: item.running ? "running" : "exited",
          ExitCode: 1, FinishedAt: item.running ? "0001-01-01T00:00:00Z" : "2026-01-01T00:00:00Z" })
        : String(item.running) };
    }
    if (args[0] === "stop" && found) found[1].running = false;
    if (args[0] === "start" && found) { found[1].running = true; control.started(found[1].args, found[1].id, found[1].options); }
    if (args[0] === "rm" && found) containers.delete(found[0]);
    return ok;
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ entries: [{ id: "greet", status: "ready", loadError: null }] }));
});
afterEach(async () => { vi.unstubAllEnvs(); vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); await rm(home, { recursive: true, force: true }); if (copy !== undefined) await rm(copy, { recursive: true, force: true }); copy = undefined; });

const launch = () => deployLocalDocker({ projectPath: root, name: NAME, port: 18452, docker, healthTimeoutMs: 0,
  managedRevision: { expectedAdmissionGeneration: readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0 } });
const started = () => calls.filter(({ args }) => (args[0] === "run" && args.includes("--detach")) || args[0] === "start");
const parkedNameOf = (container: string, id: string) => `${container}-retired-${id.slice(0, 8)}`;
/** Parks the live managed boot as a same-port rollback does (renamed by its id's first 8 hex) and leaves it not running. */
function park(): { readonly id: string; readonly parked: string } {
  const record = readLocalRecord(root, NAME)!, live = record.revisions.find(item => item.revision === record.current)!;
  const held = containers.get(live.container)!;
  expect(held.id).toBe(record.managed!.containerId);
  containers.delete(live.container);
  held.running = false;
  const parked = parkedNameOf(live.container, held.id);
  containers.set(parked, held);
  return { id: held.id, parked };
}
function expectRefused(error: unknown) {
  expect(error).toBeInstanceOf(LiveRevisionUnproven);
  expect((error as Error).message).toMatch(/^Resuming the stopped live revision of fixture is refused: revision 1's record /);
  expect(started()).toEqual([]);
  expect(calls.filter(({ env }) => env !== undefined && Object.keys(env).length > 0)).toEqual([]);
}

describe("a deploy resumes a parked managed boot only when that boot is proven this deployment's by its id", () => {
  it("resumes a proven parked boot (its full id is the recorded one and its labels name this deployment)", async () => {
    await launch();
    const { parked } = park();
    calls.length = 0;
    const result = await launch().then(value => value, (caught: unknown) => caught);
    expect(result instanceof Error ? `${result.name}: ${result.message}` : undefined).toBeUndefined();
    // The restore boot is created from the parked boot's configuration and labelled as revision 1; the parked container is then removed.
    const restore = started()[0]?.args;
    expect(restore).toBeDefined();
    expect(restore!.some(arg => arg === `${LABELS.revision}=1`)).toBe(true);
    expect(containers.has(parked)).toBe(false);
  });

  it("refuses when the parked name holds a container whose full id is not the recorded one", async () => {
    await launch();
    const { id, parked } = park();
    // Another container (same labels, same 8-hex prefix) holds the parked name; the recorded boot itself is gone.
    const held = containers.get(parked)!;
    containers.set(parked, { ...held, id: `${id.slice(0, 8)}${"e".repeat(56)}` });
    calls.length = 0;
    expectRefused(await launch().then(() => undefined, (caught: unknown) => caught));
    expect(calls.some(({ args }) => args[0] === "rm" || args[0] === "rename")).toBe(false);
  });

  for (const label of [LABELS.owner, LABELS.name, LABELS.prefix, LABELS.revision, LABELS.managed] as const) {
    it(`refuses when the parked boot's ${label} label is not this deployment's`, async () => {
      await launch();
      const { parked } = park();
      const held = containers.get(parked)!;
      const args = held.args.map((arg, i) => held.args[i - 1] === "--label" && arg.startsWith(`${label}=`) ? `${label}=elsewhere` : arg);
      expect(args).not.toEqual(held.args);
      containers.set(parked, { ...held, args });
      calls.length = 0;
      expectRefused(await launch().then(() => undefined, (caught: unknown) => caught));
    });
  }

  it("refuses when the record's managed container id is not a full Docker id", async () => {
    await launch();
    const { id } = park();
    const held = readLocalRecord(root, NAME)!;
    writeLocalRecord(root, { ...held, managed: { ...held.managed!, containerId: id.slice(0, 12) } } as never, held.generation!);
    calls.length = 0;
    expectRefused(await launch().then(() => undefined, (caught: unknown) => caught));
  });

  it("refuses a planted record: the deployment record copied into a fresh project naming this project's parked boot", async () => {
    await launch();
    park();
    copy = await mkdtemp(path.join(SCRATCH, "parked-resume-proof-copy-"));
    await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), copy, { recursive: true });
    await mkdir(path.join(copy, ".omega", "deploy", "local"), { recursive: true });
    await cp(path.join(root, ".omega", "deploy", "local", NAME), path.join(copy, ".omega", "deploy", "local", NAME), { recursive: true });
    calls.length = 0;
    const error = await deployLocalDocker({ projectPath: copy, name: NAME, port: 18452, docker, healthTimeoutMs: 0,
      managedRevision: { expectedAdmissionGeneration: readLocalRecord(copy, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0 } })
      .then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(LiveRevisionUnproven);
    expect(started()).toEqual([]);
    expect(calls.filter(({ env }) => env !== undefined && Object.keys(env).length > 0)).toEqual([]);
  });
});
