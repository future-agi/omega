// Round 11, group B (RED first). S13: a local rollback records a new revision (the next number) serving the target's recorded image.
// The rollback prints which revision it went to and which revision now serves (back, or forward when the target's content is newer than
// the live revision's), `omega deploy revisions` lists the rollback revision with a CHANGE of `rollback to rN` and a neutral STATUS, and
// status's "Last change" names the rollback. The deployer is a synthetic seam and the record a synthetic file; nothing here talks to Docker.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";
import { releaseStatusLines } from "./deploy-release.js";

const seam = vi.hoisted(() => ({ rollback: vi.fn(), revisions: vi.fn(), proven: vi.fn() }));
vi.mock("@omega/agent-server", async () => ({
  ...await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"),
  rollbackLocalDocker: seam.rollback, localDockerRevisions: seam.revisions, revisionNamesProvenHere: seam.proven
}));

const NAME = "ux";
let root = "";
type Entry = Record<string, unknown> & { revision: number };
const entry = (revision: number, extra: object = {}): Entry => ({ revision, image: `omega-deploy-ux:r${revision}`, container: `omega-deploy-ux-r${revision}`,
  bundleSha256: "b".repeat(64), contentSha256: "c".repeat(64), createdAt: `2026-11-26T04:${String(revision).padStart(2, "0")}:00.000Z`, status: "replaced",
  environment: { env: { LOG_LEVEL: "info" }, secrets: [] }, ...extra });
function record(revisions: Entry[], current: number) {
  return { schema: "omega-local-deployment/1", name: NAME, prefix: "omega-deploy", port: 18699, volume: "omega-deploy-ux-data", studio: false, current,
    revisions: revisions.map((item) => item.revision === current ? { ...item, status: "live" } : item) };
}
function writeRecord(value: object): void {
  const file = path.join(root, ".omega", "deploy", "local", NAME, "deployment.json");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
}
/** What localDockerRevisions returns for a record (its view, newest first). */
function views(value: ReturnType<typeof record>) {
  return [...value.revisions].sort((a, b) => b.revision - a.revision).map((item) => ({
    revision: item.revision, status: item.status, current: item.revision === value.current, image: item.image, container: item.container,
    createdAt: item.createdAt, bundleSha256: item.bundleSha256, source: "build",
    ...(typeof item.imageOf === "number" ? { imageOf: item.imageOf, change: item.change } : {}),
    ...(typeof item.rolledBackAt === "string" ? { rolledBackAt: item.rolledBackAt, ...(typeof item.rolledBackFrom === "number" ? { rolledBackFrom: item.rolledBackFrom } : {}) } : {})
  }));
}
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, all: () => [...out, ...err].join("\n"), io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}
const cells = (line: string) => line.trim().replace(/^\* /u, "").split(/ {2,}/u);
const rowOf = (run: ReturnType<typeof capture>, revision: number) => cells(run.out.find((line) => cells(line)[0] === `r${revision}`)!);
const scope = () => ["--local-docker", "--project", root, "--name", NAME];
const rolled = (revision: number, previous: number, target: number, forward: boolean) => ({
  name: NAME, revision, previousRevision: previous, url: "http://127.0.0.1:18699", port: 18699, container: `omega-deploy-ux-r${revision}`,
  image: `omega-deploy-ux:r${revision}`, volume: "omega-deploy-ux-data", tokenFile: path.join(root, "token"), studioUrl: null,
  entries: [{ id: "greet", status: "ready", error: null }], rollbackTarget: { revision: target, image: `omega-deploy-ux:r${target}`, forward }
});

// r10 built; r11 an env set from r10; r14 built; r15 a rollback to r11 (whose image is r10's); r16 a rollback to r14 (forward).
const HISTORY = [entry(10), entry(11, { imageOf: 10, change: "env", environment: { env: { LOG_LEVEL: "debug" }, secrets: [] } }), entry(14),
  entry(15, { imageOf: 11, change: "rollback", environment: { env: { LOG_LEVEL: "debug" }, secrets: [] } }), entry(16, { imageOf: 14, change: "rollback" })];

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-r11-b-")));
  for (const fn of Object.values(seam)) fn.mockReset();
  seam.proven.mockResolvedValue(true);
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

describe("S13: a rollback is a new revision", () => {
  it("R11-B-ROLLED-BACK: the result line names the target, the new live revision, the image it serves and the one that was live", async () => {
    writeRecord(record(HISTORY.slice(0, 4), 15));
    seam.rollback.mockResolvedValueOnce(rolled(15, 14, 11, false));
    const run = capture();
    expect(await deployCommand(["rollback", "11", ...scope(), "--yes"], run.io)).toBe(0);
    expect(run.out).toContain("Rolled back ux to revision 11: revision 15 is live (it serves revision 11's image omega-deploy-ux:r11; revision 14 was live).");
    // The undo is a full rollback to the revision that was live, which itself creates the next revision.
    expect(run.out.at(-1)).toBe(`To undo: omega deploy rollback 14 --local-docker --project ${root} --name ux --yes`);
    expect(run.all()).not.toMatch(/Rolled back ux: revision/u);
  });

  it("R11-B-ROLLED-FORWARD: a target newer than the content the live revision serves rolls forward", async () => {
    writeRecord(record(HISTORY, 16));
    seam.rollback.mockResolvedValueOnce(rolled(16, 15, 14, true));
    const run = capture();
    expect(await deployCommand(["rollback", "14", ...scope(), "--yes"], run.io)).toBe(0);
    expect(run.out).toContain("Rolled forward ux to revision 14: revision 16 is live (it serves revision 14's image omega-deploy-ux:r14; revision 15 was live).");
    expect(run.all()).not.toMatch(/Rolled back/u);
    expect(run.out.at(-1)).toBe(`To undo: omega deploy rollback 15 --local-docker --project ${root} --name ux --yes`);
  });

  it("R11-B-JSON: --json keeps from/to/completed and adds the new revision's number", async () => {
    writeRecord(record(HISTORY.slice(0, 4), 15));
    seam.rollback.mockResolvedValueOnce(rolled(15, 14, 11, false));
    const run = capture();
    expect(await deployCommand(["rollback", "11", ...scope(), "--yes", "--json"], run.io)).toBe(0);
    expect(JSON.parse(run.out.join("\n"))).toMatchObject({ deployment: { revision: 15 }, rollback: { from: 14, to: 11, revision: 15, completed: true } });
  });

  it("R11-B-REVISIONS: revisions lists a rollback revision with CHANGE `rollback to rN` and a neutral STATUS", async () => {
    const value = record(HISTORY, 16);
    writeRecord(value);
    seam.revisions.mockResolvedValue(views(value));
    const run = capture();
    expect(await deployCommand(["revisions", ...scope()], run.io)).toBe(0);
    expect(rowOf(run, 16)[1]).toBe("live");
    expect(rowOf(run, 16)[5]).toBe("rollback to r14");
    expect(rowOf(run, 15)[1]).toBe("replaced");
    // r11's image is r10's (an env set re-tag): the rollback names the revision that built it, as IMAGE does.
    expect(rowOf(run, 15)[5]).toBe("rollback to r11 (image from r10)");
    expect(rowOf(run, 15)[3]).toBe("omega-deploy-ux:r15 (image from r10)");
    expect(rowOf(run, 16)[3]).toBe("omega-deploy-ux:r16 (image from r14)");
    expect(run.all()).not.toContain("rolled back to from");
  });

  it("R11-B-LEGACY-STATUS: a record written by an earlier rollback (rolledBackAt/rolledBackFrom) reads neutral STATUS too", async () => {
    const value = record([entry(1), entry(2, { rolledBackAt: "2026-11-26T05:00:00.000Z", rolledBackFrom: 3 }), entry(3, { rolledBackAt: "2026-11-26T05:10:00.000Z", rolledBackFrom: 2 })], 3);
    writeRecord(value);
    seam.revisions.mockResolvedValue(views(value));
    const run = capture();
    expect(await deployCommand(["revisions", ...scope()], run.io)).toBe(0);
    expect(rowOf(run, 3)[1]).toBe("live");
    expect(rowOf(run, 2)[1]).toBe("replaced");
    expect(run.all()).not.toMatch(/rolled back to/u);
  });

  it("R11-B-LAST-CHANGE: status's Last change names a rollback revision and its target, back or forward", () => {
    // Status names the last change while the failure it recovered from is the latest one (one revision went live after it).
    const back = releaseStatusLines(record([entry(10), entry(11), entry(14), entry(15, { status: "failed", failure: "release command exit 3" }),
      entry(16, { imageOf: 11, change: "rollback" })], 16) as never, NAME);
    expect(back).toContain("Last change: r16 rolled back to r11 (2026-11-26T04:16:00.000Z)");
    const forward = releaseStatusLines(record([entry(10), entry(11), entry(14), entry(15, { imageOf: 11, change: "rollback" }),
      entry(16, { status: "failed", failure: "release command exit 3" }), entry(17, { imageOf: 14, change: "rollback" })], 17) as never, NAME);
    expect(forward).toContain("Last change: r17 rolled forward to r14 (2026-11-26T04:17:00.000Z)");
  });
});
