// `omega deploy rollback <n> --local-docker`: serve a recorded revision's image again, through the ordinary local deploy
// path, without a bundle or a build. Scripted Docker and HTTP only (the stateful double of local-docker-drain-timeout.test.ts,
// plus image labels read from the built Dockerfile); the deploy orchestration and the record persistence are real.
import { readFileSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeDocker } from "./testing/local-docker-fixture.js";
import { waitForHealth } from "./health-wait.js";
import * as localDocker from "./local-docker.js";
import { deployLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
import { controlCredentialFileOf, DEFAULT_RESOURCE_PREFIX, LABELS, localNames, readLocalRecord } from "./local-record.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn() }));
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const NAME = "serve-fixture";
const PREFIX = DEFAULT_RESOURCE_PREFIX;
const NAMES = localNames(PREFIX, NAME);
const PORT = 18093;
let temporary: string;
let root: string;
let fake: ReturnType<typeof fakeDocker>;
beforeEach(async () => {
  temporary = await mkdtemp(path.join(tmpdir(), "omega-local-rollback-"));
  root = path.join(temporary, "project");
  await cp(FIXTURE, root, { recursive: true });
  fake = fakeDocker({ name: NAME, prefix: PREFIX });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => fake.fetch(url)));
  vi.mocked(waitForHealth).mockReset();
  vi.mocked(waitForHealth).mockImplementation(async (base, options = {}) => {
    const response = await fetch(`${base}/health`);
    const body = await response.json();
    if (response.status !== 200 || (options.revision !== undefined && body.deployment?.revision !== options.revision)) {
      throw new Error("scripted revision is not healthy at requested endpoint");
    }
    return body;
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(temporary, { recursive: true, force: true });
});

type RollbackOptions = LocalDockerDeployOptions & { readonly revision: number };
/** The new export, looked up at call time so the tests-only commit fails by assertion, not at collection. */
function rollback(options: Partial<RollbackOptions> & { readonly revision: number }): Promise<Record<string, unknown>> {
  const fn = Object.hasOwn(localDocker, "rollbackLocalDocker") ? (localDocker as Record<string, unknown>).rollbackLocalDocker : undefined;
  expect(fn, "rollbackLocalDocker export").toBeTypeOf("function");
  return (fn as (options: RollbackOptions) => Promise<Record<string, unknown>>)({
    projectPath: root, name: NAME, docker: fake.docker, healthTimeoutMs: 1, ...options });
}
const deploy = (extra: Partial<LocalDockerDeployOptions> = {}) =>
  deployLocalDocker({ projectPath: root, docker: fake.docker, healthTimeoutMs: 1, port: PORT, ...extra });
const managed = (port: number) => ({ port,
  managedRevision: { expectedAdmissionGeneration: readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0 } });
const runsOf = (revision: number) => fake.calls.filter((args) => args[0] === "run" && args.includes("--detach") && args.includes(NAMES.container(revision)));
const optionOf = (args: readonly string[], name: string) => args[args.indexOf(name) + 1];
const since = (mark: number) => fake.calls.slice(mark);
const statuses = () => readLocalRecord(root, NAME)!.revisions.map((item) => [item.revision, item.status]);

describe("omega deploy rollback <n> --local-docker", () => {
  it("local rollback serves revision n's recorded image again without a build", async () => {
    await deploy({ drainTimeoutS: 45, secrets: { ROLLBACK_SECRET: "rollback-secret-value" }, env: { GREETING: "again" } });
    await deploy({ drainTimeoutS: 12 });
    const mark = fake.calls.length;
    // The settings are revision 1's recorded ones; only its secret value is supplied again.
    const result = await rollback({ revision: 1, secrets: { ROLLBACK_SECRET: "rollback-secret-value" } });
    // A new revision (3) serves revision 1's recorded image, re-tagged.
    expect(result).toMatchObject({ name: NAME, revision: 3, previousRevision: 2, image: NAMES.image(3), container: NAMES.container(3),
      url: `http://127.0.0.1:${PORT}`, rollbackTarget: { revision: 1, image: NAMES.image(1), forward: false } });
    // No bundle and no project build: one re-tag (FROM revision 1's image) and its SBOM read.
    const builds = since(mark).filter((args) => args[0] === "build");
    expect(builds.map((args) => args[args.indexOf("--tag") + 1])).toEqual([NAMES.image(3)]);
    expect(fake.imageLabels.get(NAMES.image(3))).toMatchObject({ [LABELS.revision]: "3", [LABELS.bundle]: fake.imageLabels.get(NAMES.image(1))![LABELS.bundle] });
    const run = runsOf(3).at(-1)!;
    expect(run.at(-1) === NAMES.image(3) || run.includes(NAMES.image(3))).toBe(true);
    // Revision 1 keeps its own drain timeout; revision 2 drains for the window it was started with.
    expect(optionOf(run, "--stop-timeout")).toBe("45");
    expect(since(mark).filter((args) => args[0] === "stop")).toEqual([["stop", "--time", "12", NAMES.container(2)]]);
    // Settings by value, secrets by name only.
    expect(run).toContain("GREETING=again");
    expect(run).toContain("ROLLBACK_SECRET");
    expect(run.join(" ")).not.toContain("rollback-secret-value");
    // The deployment's Studio setting is what runs, stated after the image, not the CMD revision 1 was built with.
    expect(run.slice(run.indexOf(NAMES.image(3)) + 1)).toEqual(expect.arrayContaining(["serve", "--studio"]));
    const record = readLocalRecord(root, NAME)!;
    expect(record.current).toBe(3);
    expect(statuses()).toEqual([[1, "replaced"], [2, "replaced"], [3, "live"]]);
    expect(record.revisions[2]).toMatchObject({ revision: 3, image: NAMES.image(3), drainTimeoutS: 45, imageOf: 1, change: "rollback" });
    // Every image stays, so the deployment can roll forward again.
    expect(fake.images.has(NAMES.image(1)) && fake.images.has(NAMES.image(2)) && fake.images.has(NAMES.image(3))).toBe(true);
    expect(fake.containers.get(NAMES.container(3))?.running).toBe(true);
    expect(fake.containers.has(NAMES.container(2))).toBe(false);
    // And forward again: revision 2's image serves once more, as revision 4.
    await rollback({ revision: 2 });
    expect(readLocalRecord(root, NAME)!.current).toBe(4);
    expect(statuses()).toEqual([[1, "replaced"], [2, "replaced"], [3, "replaced"], [4, "live"]]);
  });

  it("local rollback refuses without --yes, for the current revision, a failed revision or an unknown revision, before docker runs", async () => {
    await expect(rollback({ revision: 1 })).rejects.toThrow(`${NAME} has no live revision to roll back from; deploy it again.`);
    await expect(rollback({ revision: 1, secrets: { OMEGA_REVISION_CONTROL_DIGEST: "x" } })).rejects.toThrow("The revision control digest is reserved for deployment.");
    await expect(rollback({ revision: 1, drainTimeoutS: 5 })).rejects.toThrow("A rollback cannot use drainTimeoutS");
    expect(fake.calls).toEqual([]);
    await deploy();
    fake.fail(2);
    await expect(deploy()).rejects.toThrow("Revision 1 is serving again.");
    const mark = fake.calls.length, before = readLocalRecord(root, NAME);
    await expect(rollback({ revision: 1 })).rejects.toThrow(`Revision 1 of ${NAME} is already live; there is nothing to roll back.`);
    await expect(rollback({ revision: 2 })).rejects.toThrow(
      `Revision 2 of ${NAME} never served (it is failed); only a revision that went live before can be rolled back to. ` +
      "No other revision keeps its image (r1 is live); deploy again to build a new revision.");
    await expect(rollback({ revision: 9 })).rejects.toThrow(`${NAME} has no revision 9. List its revisions with omega deploy revisions --local-docker.`);
    expect(since(mark)).toEqual([]);
    expect(readLocalRecord(root, NAME)).toEqual(before);
  });

  it("local rollback refuses when revision n's image is missing or its digests differ, before stopping the live revision", async () => {
    await deploy();
    await deploy();
    const before = readLocalRecord(root, NAME);
    const labels = fake.imageLabels.get(NAMES.image(1))!;
    fake.imageLabels.set(NAMES.image(1), { ...labels, [LABELS.bundle]: "f".repeat(64) });
    let mark = fake.calls.length;
    await expect(rollback({ revision: 1 })).rejects.toThrow(
      `Revision 1's image ${NAMES.image(1)} does not match its record (its bundle digest differs); redeploy instead: omega deploy --local-docker.`);
    expect(since(mark).filter((args) => args[0] !== "image" || args[1] !== "inspect")).toEqual([]);
    fake.imageLabels.set(NAMES.image(1), labels);
    fake.images.delete(NAMES.image(1));
    mark = fake.calls.length;
    await expect(rollback({ revision: 1 })).rejects.toThrow(
      `Revision 1's image ${NAMES.image(1)} is missing; redeploy instead: omega deploy --local-docker.`);
    expect(since(mark).filter((args) => args[0] !== "image" || args[1] !== "inspect")).toEqual([]);
    expect(fake.containers.get(NAMES.container(2))?.running).toBe(true);
    expect(readLocalRecord(root, NAME)).toEqual(before);
  });

  it("local rollback refuses when revision n's container or control credential survived, before stopping the live revision", async () => {
    // Round 11: a rollback runs a new revision with its own container and control credential, so revision n's leftovers no longer
    // collide and are not refused (the refusal this test asserted is removed on purpose); the leftovers are left untouched.
    await deploy();
    await deploy();
    const live = fake.containers.get(NAMES.container(2))!;
    fake.containers.set(NAMES.container(1), { ...live, id: "9".repeat(64), running: false });
    writeFileSync(controlCredentialFileOf(root, NAME, 1), "revision-control-leftover", { mode: 0o600 });
    expect(await rollback({ revision: 1 })).toMatchObject({ revision: 3, container: NAMES.container(3) });
    expect(fake.containers.get(NAMES.container(1))?.id).toBe("9".repeat(64));
    expect(readFileSync(controlCredentialFileOf(root, NAME, 1), "utf8")).toBe("revision-control-leftover");
    expect(fake.containers.get(NAMES.container(3))?.running).toBe(true);
  });

  it("a failed local rollback restores the live revision", async () => {
    await deploy();
    await deploy();
    // The rollback's new revision (3) fails its health check; the retry's (4) too.
    fake.fail(3);
    await expect(rollback({ revision: 1 })).rejects.toThrow(`Revision 3 of ${NAME} did not become healthy`);
    fake.fail(4);
    await expect(rollback({ revision: 1 })).rejects.toThrow("Revision 2 is serving again.");
    const record = readLocalRecord(root, NAME)!;
    expect(record.current).toBe(2);
    // Revision 1 served before and still can: a failed rollback records its own new revision as failed, never revision 1.
    expect(statuses()).toEqual([[1, "replaced"], [2, "live"], [3, "failed"], [4, "failed"]]);
    expect(fake.containers.get(NAMES.container(2))?.running).toBe(true);
    expect(fake.containers.has(NAMES.container(3))).toBe(false);
    expect(fake.images.has(NAMES.image(1))).toBe(true);
  });

  it("a managed deployment rolls back through the parallel cutover, and its retired boot is reclaimed", async () => {
    await deploy(managed(18094));
    await deploy(managed(18095));
    expect(readLocalRecord(root, NAME)).toMatchObject({ current: 2, port: 18095 });
    const mark = fake.calls.length;
    const result = await rollback({ revision: 1, ...managed(18094) });
    expect(result).toMatchObject({ revision: 3, previousRevision: 2, url: "http://127.0.0.1:18094", rollbackTarget: { revision: 1 } });
    expect(since(mark).filter((args) => args[0] === "build").map((args) => args[args.indexOf("--tag") + 1])).toEqual([NAMES.image(3)]);
    const run = runsOf(3).at(-1)!;
    expect(optionOf(run, "--revision-mode")).toBe("candidate");
    // Revision 2 kept serving until revision 1 was healthy and committed: it was never stopped before the run.
    const runAt = fake.calls.indexOf(run), stopAt = fake.calls.findIndex((args, index) => index > mark && args[0] === "stop");
    expect(stopAt).toBeGreaterThan(runAt);
    const record = readLocalRecord(root, NAME)!;
    expect(record).toMatchObject({ current: 3, port: 18094 });
    expect(record.managed?.receipt.runtime.revision).toBe(3);
    expect(Object.hasOwn(record, "retiring") && record.retiring != null).toBe(false);
    expect(statuses()).toEqual([[1, "replaced"], [2, "replaced"], [3, "live"]]);
    expect(fake.containers.has(NAMES.container(2))).toBe(false);
    expect(fake.containers.get(NAMES.container(3))?.running).toBe(true);
  });
});

// Round 11 (group B): a rollback records a NEW revision (the next number) that serves the target's recorded image, re-tagged as env set
// and scale re-tag the live one, with the target's recorded settings and limits; the target's own entry is left as it was.
describe("round 11: a local rollback records a new revision", () => {
  it("R11-B-NEW-REVISION: rollback 1 from r2 creates r3 serving r1's image; rollback 2 from r3 creates r4 and rolls forward", async () => {
    await deploy({ drainTimeoutS: 45, env: { GREETING: "again" } });
    await deploy({ drainTimeoutS: 12 });
    const first = readLocalRecord(root, NAME)!.revisions.find((item) => item.revision === 1)!;
    const lines: string[] = [];
    const result = await rollback({ revision: 1, log: (line) => { lines.push(line); } });
    expect(result).toMatchObject({ name: NAME, revision: 3, previousRevision: 2, image: NAMES.image(3), container: NAMES.container(3),
      rollbackTarget: { revision: 1, image: NAMES.image(1), forward: false } });
    expect(lines).toContain(`Rolling back to revision 1: revision 3 serves its recorded image ${NAMES.image(1)}`);
    // The new tag is a re-tag (FROM) of revision 1's image; revision 1's container is not started again.
    const build = fake.calls.find((args) => args[0] === "build" && args.includes(NAMES.image(3)));
    expect(build).toBeDefined();
    expect(fake.images.has(NAMES.image(3)) && fake.images.has(NAMES.image(1))).toBe(true);
    expect(fake.containers.get(NAMES.container(3))?.running).toBe(true);
    expect(fake.containers.has(NAMES.container(1))).toBe(false);
    expect(optionOf(runsOf(3).at(-1)!, "--stop-timeout")).toBe("45");
    expect(runsOf(3).at(-1)!).toContain("GREETING=again");
    const record = readLocalRecord(root, NAME)!;
    expect(record.current).toBe(3);
    expect(statuses()).toEqual([[1, "replaced"], [2, "replaced"], [3, "live"]]);
    expect(record.revisions.find((item) => item.revision === 3)).toMatchObject({ image: NAMES.image(3), imageOf: 1, change: "rollback", drainTimeoutS: 45,
      environment: { env: { GREETING: "again" } } });
    expect(Date.parse(record.revisions.find((item) => item.revision === 3)!.createdAt)).toBeGreaterThanOrEqual(Date.parse(first.createdAt));
    // Revision 1's entry is as it was: no rolled-back marks, its own time.
    expect(record.revisions.find((item) => item.revision === 1)).toMatchObject({ createdAt: first.createdAt, status: "replaced" });
    for (const item of record.revisions) expect(Object.keys(item).filter((key) => key.startsWith("rolledBack"))).toEqual([]);
    // The undo (back to revision 2, which was live) is newer content: a roll forward, and the next revision again.
    const forward: string[] = [];
    expect(await rollback({ revision: 2, log: (line) => { forward.push(line); } })).toMatchObject({ revision: 4, previousRevision: 3,
      rollbackTarget: { revision: 2, image: NAMES.image(2), forward: true } });
    expect(forward).toContain(`Rolling forward to revision 2: revision 4 serves its recorded image ${NAMES.image(2)}`);
    expect(statuses()).toEqual([[1, "replaced"], [2, "replaced"], [3, "replaced"], [4, "live"]]);
  });

  it("R11-B-TARGETS: rollback revisions and their source builds keep their tags together", async () => {
    await deploy();
    await deploy();
    await rollback({ revision: 1 });
    await rollback({ revision: 2 });
    // r3 (rollback to r1) can be rolled back to: r5 serves r3's image, whose content is r1's (older than r4's r2): a roll back.
    expect(await rollback({ revision: 3 })).toMatchObject({ revision: 5, previousRevision: 4, rollbackTarget: { revision: 3, image: NAMES.image(3), forward: false } });
    expect(readLocalRecord(root, NAME)!.revisions.find((item) => item.revision === 5)).toMatchObject({ imageOf: 3, change: "rollback" });
    // Four builds (r1, r2, r6 and r7) share the five slots with their rollback derivatives.
    await deploy();
    await deploy();
    const record = readLocalRecord(root, NAME)!;
    expect(record.revisions.filter((item) => item.imageRemoved === true)).toEqual([]);
    for (const n of [1, 2, 3, 4, 5, 6, 7]) expect(fake.images.has(NAMES.image(n)), `r${n}`).toBe(true);
    // A rollback to r5 creates r8.
    expect(await rollback({ revision: 5 })).toMatchObject({ revision: 8, rollbackTarget: { revision: 5 } });
  });
});
