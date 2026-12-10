// A rollback the deployer refuses because the revision's image was removed, or because the revision failed (it never served):
// the CLI prints the refusal, then one runnable command for the revision nearest the live one that can be rolled back to. The deployer is a
// synthetic seam; the record on disk is what the CLI reads to choose the target.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";

const local = vi.hoisted(() => ({ rollback: vi.fn() }));
vi.mock("@omega/agent-server", async () => ({
  ...await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"), rollbackLocalDocker: local.rollback
}));

const NAME = "sample";
let root: string;
function write(revisions: ReadonlyArray<readonly [number, string, Record<string, unknown>?]>, current: number, prefix = "omega-deploy") {
  const directory = path.join(root, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name: NAME, prefix, port: 43123,
    volume: "v", studio: false, current, revisions: revisions.map(([n, status, extra]) => ({ revision: n, image: `omega-deploy-sample:r${n}`,
      container: `omega-deploy-sample-r${n}`, createdAt: "2026-11-01T00:00:00Z", status, bundleSha256: String(n % 10).repeat(64), contentSha256: "c".repeat(64), ...extra })) }));
}
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}
const rollback = (revision: number) => ["rollback", String(revision), "--local-docker", "--project", root, "--name", NAME, "--yes"];
const command = (revision: number) => `Roll back to r${revision}: omega deploy rollback ${revision} --local-docker --project ${root} --name ${NAME} --yes`;
async function refused(revision: number, message: string) {
  const { LocalDeployError } = await import("@omega/agent-server");
  local.rollback.mockRejectedValueOnce(new LocalDeployError(message));
  const run = capture();
  const code = await deployCommand(rollback(revision), run.io);
  return { code, out: run.out, err: run.err };
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-rollback-refusal-")));
  local.rollback.mockReset();
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("a refused local rollback prints one runnable command for the revision nearest the live one that can be rolled back to", () => {
  const HISTORY = [[1, "replaced", { imageRemoved: true }], [2, "replaced", { imageRemoved: true }], [3, "replaced"], [4, "failed"], [5, "replaced"],
    [6, "replaced"], [7, "replaced"], [8, "live"]] as const;

  it("a removed image: the message as the deployer words it, then the command for the kept revision nearest the live one", async () => {
    write(HISTORY, 8);
    const result = await refused(1, "Revision 1's image was removed.");
    expect(result).toEqual({ code: 2, out: [], err: ["Revision 1's image was removed.", command(7)] });
  });

  it("a failed revision: the revision nearest the live one that served and kept its image", async () => {
    write(HISTORY, 8);
    const result = await refused(4, "Revision 4 of sample never served (it is failed).");
    expect(result).toEqual({ code: 2, out: [], err: ["Revision 4 of sample never served (it is failed).", command(7)] });
  });

  it("a removed image beside a live revision with a higher number: the live revision is never the target", async () => {
    write([[1, "replaced", { imageRemoved: true }], [2, "replaced"], [3, "live"]], 3);
    expect((await refused(1, "Revision 1's image was removed.")).err).toEqual(["Revision 1's image was removed.", command(2)]);
  });

  it("names no command when no revision can be rolled back to", async () => {
    write([[1, "replaced", { imageRemoved: true }], [2, "failed"], [3, "live"]], 3);
    expect(await refused(1, "Revision 1's image was removed.")).toEqual({ code: 2, out: [], err: ["Revision 1's image was removed."] });
    expect((await refused(2, "Revision 2 of sample never served (it is failed).")).err).toEqual(["Revision 2 of sample never served (it is failed)."]);
  });

  it("a non-default --prefix is in the command", async () => {
    write(HISTORY, 8, "team-a");
    const { LocalDeployError } = await import("@omega/agent-server");
    local.rollback.mockRejectedValueOnce(new LocalDeployError("Revision 1's image was removed."));
    const run = capture();
    expect(await deployCommand([...rollback(1), "--prefix", "team-a"], run.io)).toBe(2);
    expect(run.err).toEqual(["Revision 1's image was removed.", `${command(7)} --prefix team-a`.replace(" --yes --prefix team-a", " --prefix team-a --yes")]);
  });

  it("a refusal that is not about the revision itself (a held lock, a namespace refusal) prints no command, even for a failed or removed revision", async () => {
    write(HISTORY, 8);
    expect((await refused(1, "Another deploy of sample is in progress.")).err).toEqual(["Another deploy of sample is in progress."]);
    expect((await refused(4, "Docker namespace omega-deploy-sample contains x, which is not owned by this project. Pass a distinct --name or --prefix.")).err)
      .toEqual(["Docker namespace omega-deploy-sample contains x, which is not owned by this project. Pass a distinct --name or --prefix."]);
  });

  it("an unknown revision and the live revision keep their own refusals", async () => {
    write(HISTORY, 8);
    expect((await refused(9, "sample has no revision 9. List its revisions with omega deploy revisions --local-docker.")).err)
      .toEqual(["sample has no revision 9. List its revisions with omega deploy revisions --local-docker."]);
    expect((await refused(8, "Revision 8 of sample is already live; there is nothing to roll back.")).err)
      .toEqual(["Revision 8 of sample is already live; there is nothing to roll back.", command(7)]);
  });
});

describe("rollback refusal exit codes", () => {
  // A revision the deployer refuses before anything starts (removed image, never served, already live, no such revision) is a refusal
  // where nothing changed: exit 2, like other refusals. A missing --yes is a refusal too (exit 2, with the command to confirm). The
  // argument errors (two revisions, a malformed revision, an unknown option) exit 1.
  it("a missing --yes exits 2; two different revisions, a missing or malformed revision, an unknown option exit 1; each refused revision exits 2", async () => {
    write([[1, "replaced", { imageRemoved: true }], [2, "failed"], [3, "replaced"], [4, "live"]], 4);
    const base = ["--local-docker", "--project", root, "--name", NAME];
    const unconfirmed = capture();
    expect(await deployCommand(["rollback", "3", ...base], unconfirmed.io)).toBe(2);
    expect(unconfirmed.out).toEqual([]);
    expect(unconfirmed.err.join("\n")).toContain("--yes");
    for (const argv of [["rollback", "3", "--revision", "2", ...base, "--yes"], ["rollback", ...base, "--yes"],
      ["rollback", "x", ...base, "--yes"], ["rollback", "3", "--no-such-option", ...base, "--yes"]]) {
      const run = capture();
      expect(await deployCommand(argv, run.io), argv.join(" ")).toBe(1);
      expect(run.out).toEqual([]);
      expect(run.err.length).toBeGreaterThan(0);
    }
    for (const [revision, message] of [[1, "Revision 1's image was removed."], [2, "Revision 2 of sample never served (it is failed)."],
      [4, "Revision 4 of sample is already live; there is nothing to roll back."], [9, "sample has no revision 9. List its revisions with omega deploy revisions --local-docker."]] as const) {
      expect((await refused(revision, message)).code, message).toBe(2);
    }
    local.rollback.mockRejectedValueOnce(new Error("Docker could not inspect revision 3's image."));
    expect(await deployCommand(rollback(3), capture().io)).toBe(1);
  });
});
