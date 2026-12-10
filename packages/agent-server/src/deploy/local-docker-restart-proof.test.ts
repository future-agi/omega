// B2P12-2: a managed restart and a deploy's resume start the live revision's recorded image with the deployment's volume and the live
// container's full environment, so they first prove that entry (refuseUnprovenReuse, as scale and env do): its image is this deployment's
// own <prefix>-<name>:r<n>, its secrets MAC verifies under this machine's key, and its image carries this project's labels and owner.
// A planted record (a foreign image, or an entry whose MAC does not verify) starts nothing and gives no image the environment.
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { restartLocalDocker } from "./local-docker-restart.js";
import { deployLocalDocker, LiveRevisionUnproven, LocalRetiredContainerForeign } from "./local-docker.js";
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
let root: string, home: string;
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
  root = await mkdtemp(path.join(SCRATCH, "restart-proof-"));
  home = await mkdtemp(path.join(SCRATCH, "restart-proof-home-"));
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
afterEach(async () => { vi.unstubAllEnvs(); vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); await rm(home, { recursive: true, force: true }); });

const launch = () => deployLocalDocker({ projectPath: root, name: NAME, port: 18452, docker, healthTimeoutMs: 0,
  managedRevision: { expectedAdmissionGeneration: readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0 } });
const restart = () => restartLocalDocker({ projectRoot: root, name: NAME, docker, healthTimeoutMs: 1_000 });
const started = () => calls.filter(({ args }) => (args[0] === "run" && args.includes("--detach")) || args[0] === "start");
/** Plants the live entry: a foreign image (the MAC no longer verifies either) or a secretsMac this machine never wrote. */
function plant(kind: "image" | "mac") {
  const held = readLocalRecord(root, NAME)!;
  const revisions = held.revisions.map(item => item.revision !== held.current ? item
    : kind === "image" ? { ...item, image: FOREIGN } : { ...item, secretsMac: (item.secretsMac ?? "").replace(/.$/, c => c === "0" ? "1" : "0") || "0".repeat(64) });
  writeLocalRecord(root, { ...held, revisions } as never, held.generation!);
}
function expectNothingStarted(error: unknown) {
  expect(error).toBeInstanceOf(LiveRevisionUnproven);
  expect((error as Error).message).not.toContain(FOREIGN);
  expect(started()).toEqual([]);
  expect(calls.some(({ args }) => args.includes(FOREIGN))).toBe(false);
  expect(calls.filter(({ env }) => env !== undefined && Object.keys(env).length > 0)).toEqual([]);
}

describe("a managed restart proves the live revision before it starts anything", () => {
  it("restarts a proven revision (the fake carries the labels a deploy gives)", async () => {
    await launch();
    calls.length = 0;
    await expect(restart()).resolves.toMatchObject({ name: NAME, revision: 1 });
    expect(started()).toHaveLength(1);
  });

  for (const kind of ["image", "mac"] as const) {
    it(`refuses a planted live entry (${kind === "image" ? "a foreign image" : "a MAC that does not verify"}): no container stops or starts, no image gets the environment`, async () => {
      await launch();
      plant(kind);
      calls.length = 0;
      const error = await restart().then(() => undefined, (caught: unknown) => caught);
      expectNothingStarted(error);
      expect((error as Error).message).toMatch(/^A restart of fixture is refused: revision 1's record /);
      expect(calls.some(({ args }) => args[0] === "stop" || args[0] === "rename")).toBe(false);
      expect([...containers.values()].filter(item => item.running)).toHaveLength(1);
    });
  }
});

describe("a deploy's resume proves the live revision before it starts it", () => {
  for (const kind of ["image", "mac"] as const) {
    it(`refuses to resume a planted stopped live entry (${kind === "image" ? "a foreign image" : "a MAC that does not verify"})`, async () => {
      await launch();
      for (const item of containers.values()) item.running = false;
      plant(kind);
      calls.length = 0;
      const error = await launch().then(() => undefined, (caught: unknown) => caught);
      expectNothingStarted(error);
      expect((error as Error).message).toMatch(/^Resuming the stopped live revision of fixture is refused: revision 1's record /);
    });
  }
});

// R1: a record's retiring entry names a container restart and deploy stop and remove by id. A planted one naming an unrelated,
// unlabelled container (a database the user runs by hand) is refused and that container keeps running.
describe("a planted retiring container is never stopped or removed", () => {
  const STRANGER = "f".repeat(64);
  function plantRetiring() {
    containers.set("user-db", { id: STRANGER, running: true, args: ["run", "--detach", "--name", "user-db", "postgres:16"], options: {} });
    const held = readLocalRecord(root, NAME)!;
    writeLocalRecord(root, { ...held, retiring: { containerId: STRANGER, revision: 2 } } as never, held.generation!);
  }
  const touched = () => calls.filter(({ args }) => ["stop", "rm", "kill"].includes(args[0]!) && args.includes(STRANGER));
  it("R1-RESTART: restart leaves an unlabelled planted retiring container running", async () => {
    await launch();
    plantRetiring();
    calls.length = 0;
    const error = await restart().then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain(STRANGER);
    expect(touched()).toEqual([]);
    expect(containers.get("user-db")?.running).toBe(true);
  });
  it("R1-DEPLOY: a deploy leaves an unlabelled planted retiring container running", async () => {
    await launch();
    plantRetiring();
    calls.length = 0;
    await launch().then(() => undefined, (caught: unknown) => caught);
    expect(touched()).toEqual([]);
    expect(containers.get("user-db")?.running).toBe(true);
  });
  // The refusal is a LiveRevisionUnproven (a refusal of a record this machine cannot prove its own), so every command that maps that
  // family to exit 2 (deploy, restart, rollback, scale, env set/unset, rotate-token) exits 2 for it too, with the same fixed text.
  const REFUSAL = "The retired boot recorded for revision 2 of fixture is not this deployment's own container (its labels do not name this project, deployment and revision), so it was not stopped or removed. If this project's deployment record was copied from elsewhere, remove .omega/deploy/local/fixture and deploy again.";
  for (const [label, run] of [["restart", () => restart()], ["deploy", () => launch()]] as const) {
    it(`R1-EXIT-${label.toUpperCase()}: the ${label} refusal of a planted retiring container is a LiveRevisionUnproven naming the retired revision, its text unchanged`, async () => {
      await launch();
      plantRetiring();
      calls.length = 0;
      const error = await run().then(() => undefined, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(LiveRevisionUnproven);
      expect(error).toBeInstanceOf(LocalRetiredContainerForeign);
      expect((error as LiveRevisionUnproven).revision).toBe(2);
      expect((error as Error).message).toBe(REFUSAL);
      expect(touched()).toEqual([]);
      expect(containers.get("user-db")?.running).toBe(true);
    });
  }
});
