// Round 11, group E (RED first).
// S7: `omega deploy revisions --local-docker` ends with one "Rollback targets:" line that lists exactly what a refused rollback lists, not
// the two-line IMAGE/keep legend. S5: a scale is undone by a direct inverse scale, a limit that was not set by `--memory none` / `--cpus
// none` (which a local scale accepts). A deploy whose keep-5 pruning removes the image the latest rollback's To undo pointed at says so,
// once. The deployer is a synthetic seam and the record a synthetic file; nothing here talks to Docker.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rollbackTargetsSentence } from "@omega/agent-server";
import { deployCommand } from "./deploy-command.js";
import { IMAGE_FROM_NOTE } from "./deploy-local-management.js";

const seam = vi.hoisted(() => ({ revisions: vi.fn(), deploy: vi.fn(), scale: vi.fn(), proven: vi.fn() }));
vi.mock("@omega/agent-server", async () => ({
  ...await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"),
  refuseUnprovenLiveEnvChange: async () => undefined, recordedReleaseProvenHere: async () => true,
  localDockerRevisions: seam.revisions, deployLocalDocker: seam.deploy, scaleLocalDocker: seam.scale, revisionNamesProvenHere: seam.proven
}));

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const NAME = "ux", SECRET = "s3cr3t-value-r11e";
let root = "", base = "";

type Entry = Record<string, unknown> & { revision: number };
const entry = (revision: number, extra: object = {}): Entry => ({ revision, image: `omega-deploy-ux:r${revision}`, container: `omega-deploy-ux-r${revision}`,
  bundleSha256: "b".repeat(64), contentSha256: "c".repeat(64), createdAt: `2026-11-${String(revision).padStart(2, "0")}T00:00:00.000Z`, status: "replaced",
  environment: { env: { LOG_LEVEL: "info" }, secrets: [] }, ...extra });
function record(revisions: Entry[], current: number) {
  return { schema: "omega-local-deployment/1", name: NAME, prefix: "omega-deploy", port: 18699, volume: "omega-deploy-ux-data", studio: false, current,
    revisions: revisions.map((item) => item.revision === current ? { ...item, status: "live" } : item) };
}
function recordFile(): string { return path.join(root, ".omega", "deploy", "local", NAME, "deployment.json"); }
function writeRecord(value: object): void {
  mkdirSync(path.dirname(recordFile()), { recursive: true });
  writeFileSync(recordFile(), JSON.stringify(value));
}
function views(value: ReturnType<typeof record>) {
  return [...value.revisions].sort((a, b) => b.revision - a.revision).map((item) => ({
    revision: item.revision, status: item.status, current: item.revision === value.current, image: item.image, container: item.container,
    createdAt: item.createdAt, bundleSha256: item.bundleSha256, source: "build",
    ...(typeof item.failure === "string" ? { failure: item.failure } : {}), ...(item.imageRemoved === true ? { imageRemoved: true } : {}),
    ...(typeof item.imageOf === "number" ? { imageOf: item.imageOf, change: item.change } : {}),
    ...(typeof item.rolledBackAt === "string" ? { rolledBackAt: item.rolledBackAt, ...(typeof item.rolledBackFrom === "number" ? { rolledBackFrom: item.rolledBackFrom } : {}) } : {})
  }));
}
function capture(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  return { out, err, all: () => [...out, ...err].join("\n"), io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env } };
}
beforeEach(() => {
  root = base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-r11-e-")));
  for (const fn of Object.values(seam)) fn.mockReset();
  seam.proven.mockResolvedValue(true);
});
afterEach(() => { vi.restoreAllMocks(); rmSync(base, { recursive: true, force: true }); });

describe("S7: revisions ends with the rollback targets a refused rollback lists", () => {
  // r1 and r2 lost their images, r3 failed, r5 an env set and r6 a scale re-tagging r4's image, r7 live.
  const HISTORY = record([
    entry(1, { imageRemoved: true }), entry(2, { imageRemoved: true }), entry(3, { status: "failed", failure: "release command exit 3", imageRemoved: true }),
    entry(4), entry(5, { imageOf: 4, change: "env" }), entry(6, { imageOf: 5, change: "scale" }), entry(7)
  ], 7);

  it("R11-E-TARGETS: one Rollback targets line equal to the refusal's list, and no IMAGE/keep legend", async () => {
    writeRecord(HISTORY);
    seam.revisions.mockResolvedValue(views(HISTORY));
    const run = capture();
    expect(await deployCommand(["revisions", "--local-docker", "--project", root, "--name", NAME], run.io)).toBe(0);
    const refusal = /^Valid rollback targets: (.*); or deploy again to build a new revision\.$/u.exec(rollbackTargetsSentence(HISTORY as never));
    expect(refusal?.[1]).toBe("r4, r5, r6 (r7 is live)");
    expect(run.out).toContain(`Rollback targets: ${refusal![1]}`);
    expect(run.out.filter((line) => line.startsWith("Rollback targets:"))).toHaveLength(1);
    expect(run.all()).not.toContain("IMAGE: the tag served");
    expect(run.all()).not.toContain("A rollback can serve a revision");
    expect(run.all()).not.toMatch(/\b(fixed|never|now|previously|hosted|always)\b/iu);
    // At most one short line explains "(image from rN)", and only when a row shows it.
    const after = run.out.slice(run.out.findIndex((line) => line.startsWith("Rollback targets:")) + 1);
    expect(after.length).toBeLessThanOrEqual(1);
  });

  it("R11-E-TARGETS-NONE: with nothing to roll back to, the line says so and names the live revision", async () => {
    const only = record([entry(1, { imageRemoved: true }), entry(2)], 2);
    writeRecord(only);
    seam.revisions.mockResolvedValue(views(only));
    const run = capture();
    expect(await deployCommand(["revisions", "--local-docker", "--project", root, "--name", NAME], run.io)).toBe(0);
    expect(run.out).toContain("Rollback targets: none (r2 is live)");
    expect(run.all()).not.toContain("(image from");
  });
});

describe("S5: a scale is undone by a direct inverse scale", () => {
  const changed = { name: NAME, revision: 3, previousRevision: 2, url: "http://127.0.0.1:18699", port: 18699, container: "omega-deploy-ux-r3", image: "omega-deploy-ux:r3" };
  const scope = () => ["--local-docker", "--project", root, "--name", NAME];
  const pasted = (args: string) => `omega deploy scale --local-docker --project ${root} --name ${NAME} ${args}`;
  beforeEach(() => { writeRecord(record([entry(1), entry(2), entry(3)], 3)); });

  it("R11-E-SCALE-FROM-NONE: from no memory limit, To undo is scale --memory none (not a rollback)", async () => {
    seam.scale.mockResolvedValue({ ...changed, limits: { memory: "768m", cpus: null }, limitChanges: [{ limit: "memory", serves: "768m", was: null, wasRevision: 2 }] });
    const run = capture();
    expect(await deployCommand(["scale", ...scope(), "--memory", "768m", "--yes"], run.io)).toBe(0);
    expect(run.out).toContain(`To undo: ${pasted("--memory none --yes")}`);
    expect(run.all()).not.toContain("rollback");
  });

  it("R11-E-SCALE-BOTH: both limits moved, one from none: both flags in the inverse", async () => {
    seam.scale.mockResolvedValue({ ...changed, limits: { memory: "1g", cpus: 2 }, limitChanges: [{ limit: "memory", serves: "1g", was: "512m", wasRevision: 2 }, { limit: "cpus", serves: 2, was: null, wasRevision: 2 }] });
    const run = capture();
    expect(await deployCommand(["scale", ...scope(), "--memory", "1g", "--cpus", "2", "--yes"], run.io)).toBe(0);
    expect(run.out).toContain(`To undo: ${pasted("--memory 512m --cpus none --yes")}`);
  });

  it("R11-E-SCALE-SECRETS: the inverse carries the recorded secrets and the environment note, as env set's undo does", async () => {
    writeRecord(record([entry(1), entry(2, { environment: { env: {}, secrets: ["API_KEY"] } }), entry(3, { environment: { env: {}, secrets: ["API_KEY"] } })], 3));
    seam.scale.mockResolvedValue({ ...changed, limits: { memory: "768m", cpus: null }, limitChanges: [{ limit: "memory", serves: "768m", was: null, wasRevision: 2 }] });
    const run = capture({ API_KEY: SECRET });
    expect(await deployCommand(["scale", ...scope(), "--memory", "768m", "--yes"], run.io)).toBe(0);
    const undo = run.out.findIndex((line) => line.startsWith("To undo: "));
    expect(run.out[undo]).toBe(`To undo: ${pasted("--memory none --secret API_KEY --yes")}`);
    expect(run.out[undo + 1]).toBe("  (uses API_KEY from your environment)");
    expect(run.all()).not.toContain(SECRET);
  });

  it("R11-E-SCALE-NONE-FLAG: scale --memory none / --cpus none asks the deployer to clear the limit; undo sets it back", async () => {
    seam.scale.mockResolvedValue({ ...changed, limits: { memory: null, cpus: null }, limitChanges: [{ limit: "memory", serves: null, was: "768m", wasRevision: 2 }, { limit: "cpus", serves: null, was: 1.5, wasRevision: 2 }] });
    const run = capture();
    expect(await deployCommand(["scale", ...scope(), "--memory", "none", "--cpus", "none", "--yes"], run.io)).toBe(0);
    const options = seam.scale.mock.calls[0]![0] as Record<string, unknown>;
    expect(options.clearLimits).toEqual(["memory", "cpus"]);
    expect(Object.hasOwn(options, "memory")).toBe(false);
    expect(Object.hasOwn(options, "cpus")).toBe(false);
    expect(run.out).toContain("Scaled ux: revision 3 is live (memory no limit, was 768m; cpus no limit, was 1.5).");
    expect(run.out).toContain(`To undo: ${pasted("--memory 768m --cpus 1.5 --yes")}`);
  });

  it("R11-E-NONE-DEPLOY: --memory none is refused on a plain deploy (it clears a limit with scale only)", async () => {
    const run = capture();
    expect(await deployCommand(["--local-docker", "--project", root, "--name", NAME, "--memory", "none"], run.io)).not.toBe(0);
    expect(run.all()).toContain("--memory none");
    expect(seam.deploy).not.toHaveBeenCalled();
  });
});

describe("a deploy that removes the image the latest rollback's To undo pointed at says so once", () => {
  function project(): string {
    const directory = path.join(root, "project");
    cpSync(FIXTURE, directory, { recursive: true });
    root = directory;
    return directory;
  }
  /** The deployer commits r7 live, marking `removed` imageRemoved. */
  function deployMarking(removed: number[]) {
    seam.deploy.mockImplementation(async () => {
      const before = JSON.parse(readFileSync(recordFile(), "utf8")) as ReturnType<typeof record>;
      const next = { ...before, current: 7, revisions: [...before.revisions.map((item) => ({ ...item, status: item.status === "live" ? "replaced" : item.status,
        ...(removed.includes(item.revision) ? { imageRemoved: true } : {}) })), { ...entry(7), status: "live" }] };
      writeFileSync(recordFile(), JSON.stringify(next));
      return { name: NAME, revision: 7, previousRevision: 5, url: "http://127.0.0.1:18699", tokenFile: path.join(path.dirname(recordFile()), "token"), studioUrl: null,
        container: "omega-deploy-ux-r7", image: "omega-deploy-ux:r7", volume: "omega-deploy-ux-data", entries: [], bundle: { files: 1, sha256: "0".repeat(64), excluded: [] } };
    });
  }
  // r5 live again through a rollback from r6, whose To undo was `omega deploy rollback 6`.
  const start = () => {
    const dir = project();
    writeRecord(record([1, 2, 3, 4, 5, 6].map((n) => entry(n, n === 5 ? { rolledBackAt: "2026-11-20T00:00:00.000Z", rolledBackFrom: 6 } : {})), 5));
    return dir;
  };
  const deploy = async (dir: string) => {
    const run = capture();
    expect(await deployCommand(["--local-docker", "--project", dir, "--name", NAME], run.io)).toBe(0);
    return run;
  };

  it("R11-E-UNDO-PRUNED: one warning line naming the rollback and the removed image", async () => {
    const dir = start();
    deployMarking([1, 6]);
    const run = await deploy(dir);
    const warnings = run.all().split("\n").filter((line) => line.includes("Warning:"));
    expect(warnings).toEqual(["  Warning: the To undo printed by the rollback to r5 cannot be used: r6's image was removed."]);
    expect(warnings[0]).not.toMatch(/\b(now|previously|no longer|fixed|never|always|hosted)\b/iu);
    // Inside the summary, right after the removal line.
    expect(run.out.findIndex((line) => line.startsWith("  Warning:"))).toBe(run.out.findIndex((line) => line.startsWith("  Removed the image")) + 1);
  });

  it("R11-E-UNDO-FAILED-ROLLBACK: a failed rollback printed no To undo, so it is not the latest rollback", async () => {
    const dir = project();
    // r6 is a rollback to r3 that replaced r5; r7, a later rollback to r1, failed. The warning names r6's undo target, r5.
    writeRecord(record([1, 2, 3, 4, 5, 6, 7].map((n) => entry(n, n === 6 ? { imageOf: 3, change: "rollback" } : n === 7 ? { imageOf: 1, change: "rollback", status: "failed" } : {})), 6));
    deployMarking([1, 5]);
    const run = await deploy(dir);
    expect(run.all().split("\n").filter((line) => line.includes("Warning:"))).toEqual(["  Warning: the To undo printed by the rollback to r3 cannot be used: r5's image was removed."]);
  });

  it("R11-E-NOTE-ROLLBACK: the (image from rN) note names rollback among the re-tags", () => {
    expect(IMAGE_FROM_NOTE).toBe(`"(image from rN)": the image deploy rN built, re-tagged by env set, env unset, scale or rollback.`);
  });

  it("R11-E-UNDO-PRUNED-REVISION: a rollback recorded as its own revision warns when the revision it replaced loses its image", async () => {
    const dir = project();
    // r6 is a rollback to r3 that replaced r5 (r4 failed); its To undo was `omega deploy rollback 5`.
    writeRecord(record([1, 2, 3, 4, 5, 6].map((n) => entry(n, n === 4 ? { status: "failed" } : n === 6 ? { imageOf: 3, change: "rollback" } : {})), 6));
    deployMarking([1, 5]);
    const run = await deploy(dir);
    expect(run.all().split("\n").filter((line) => line.includes("Warning:"))).toEqual(["  Warning: the To undo printed by the rollback to r3 cannot be used: r5's image was removed."]);
  });

  it("R11-E-UNDO-KEPT: removing another revision's image prints no warning", async () => {
    const dir = start();
    deployMarking([1]);
    const run = await deploy(dir);
    expect(run.all()).not.toContain("Warning:");
  });
});
