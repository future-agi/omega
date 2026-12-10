// `omega deploy redeploy --local-docker`: serves a recorded revision again. The live one (no --revision, or its own number)
// restarts as a new container through restartLocalDocker; another one is a rollback through rollbackLocalDocker. The
// deployers and the record reader are replaced by synthetic seams (their own behaviour is covered in agent-server).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";

const local = vi.hoisted(() => ({ restart: vi.fn(), rollback: vi.fn(), record: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return { ...actual, restartLocalDocker: local.restart, rollbackLocalDocker: local.rollback, readLocalRecord: local.record };
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-local-redeploy-cli-"));
  for (const fn of Object.values(local)) fn.mockReset();
  local.record.mockReturnValue({ current: 2, revisions: [{ revision: 1, status: "replaced" }, { revision: 2, status: "live" }] });
  local.restart.mockResolvedValue({ name: "sample", revision: 2, container: "abcdef012345", url: "http://127.0.0.1:43123", drainTimeoutS: 30 });
  // A rollback records a new revision (3) serving the target's image.
  local.rollback.mockResolvedValue({
    name: "sample", revision: 3, previousRevision: 2, url: "http://127.0.0.1:18100", port: 18100, container: "omega-deploy-sample-r3",
    image: "omega-deploy-sample:r3", volume: "omega-deploy-sample-data", tokenFile: path.join(dir, "token"), studioUrl: null,
    entries: [{ id: "greet", status: "ready", error: null }], rollbackTarget: { revision: 1, image: "omega-deploy-sample:r1", forward: false }
  });
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

function capture(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env } };
}
const FLAGS = () => ["--local-docker", "--project", dir, "--name", "sample"];

describe("omega deploy redeploy --local-docker", () => {
  it("REDEPLOY-LOCAL-LIVE: without --revision, or with the live one's number, the live revision starts again as a new container", async () => {
    const run = capture();
    expect(await deployCommand(["redeploy", ...FLAGS(), "--yes"], run.io)).toBe(0);
    expect(local.restart).toHaveBeenCalledTimes(1);
    expect(local.restart.mock.calls[0]![0]).toMatchObject({ projectRoot: dir, name: "sample" });
    expect(local.rollback).not.toHaveBeenCalled();
    expect(run.out.join("\n")).toMatch(/sample: revision 2 .*http:\/\/127\.0\.0\.1:43123/);
    const same = capture();
    expect(await deployCommand(["redeploy", ...FLAGS(), "--revision", "2", "--yes", "--json"], same.io)).toBe(0);
    expect(local.restart).toHaveBeenCalledTimes(2);
    expect(local.rollback).not.toHaveBeenCalled();
    expect(JSON.parse(same.out.join("\n"))).toMatchObject({ deployment: "sample", revision: 2, url: "http://127.0.0.1:43123" });
  });

  it("REDEPLOY-LOCAL-REVISION: --revision n other than the live one serves revision n again (the rollback path), with this shell's secrets", async () => {
    const run = capture({ REDEPLOY_SECRET: "redeploy-secret-value" });
    expect(await deployCommand(["redeploy", ...FLAGS(), "--revision", "1", "--yes", "--secret", "REDEPLOY_SECRET"], run.io)).toBe(0);
    expect(local.rollback).toHaveBeenCalledTimes(1);
    expect(local.rollback.mock.calls[0]![0]).toMatchObject({ projectPath: dir, name: "sample", revision: 1, secrets: { REDEPLOY_SECRET: "redeploy-secret-value" } });
    expect(local.restart).not.toHaveBeenCalled();
    expect(run.out.join("\n")).toContain("Rolled back sample to revision 1: revision 3 is live (it serves revision 1's image omega-deploy-sample:r1; revision 2 was live).");
    expect(run.out.join("\n")).not.toContain("redeploy-secret-value");
  });

  it("REDEPLOY-LOCAL-NEEDS-YES: without --yes it refuses with exit 2 before any deployer or record read", async () => {
    for (const extra of [[], ["--revision", "1"]]) {
      const run = capture();
      expect(await deployCommand(["redeploy", ...FLAGS(), ...extra], run.io)).toBe(2);
      expect(run.err.join("\n")).toMatch(/--yes/);
    }
    expect(local.restart).not.toHaveBeenCalled();
    expect(local.rollback).not.toHaveBeenCalled();
  });

  it("REDEPLOY-LOCAL-UNKNOWN-REVISION: a revision the deployment never had prints the deployer's refusal and exits 1", async () => {
    local.rollback.mockRejectedValue(new Error("sample has no revision 9. List its revisions with omega deploy revisions --local-docker."));
    const run = capture();
    expect(await deployCommand(["redeploy", ...FLAGS(), "--revision", "9", "--yes"], run.io)).toBe(1);
    expect(run.err.join("\n")).toMatch(/has no revision 9/);
    expect(local.restart).not.toHaveBeenCalled();
  });

  it("is parsed and documented for --local-docker (it replaces the old 'needs a control plane' refusal), and refuses --watch", async () => {
    expect(() => parseDeployArgs(["redeploy", ...FLAGS(), "--yes"], "/", {})).not.toThrow();
    expect(deployHelp()).toContain("omega deploy redeploy --local-docker");
    const watch = capture();
    expect(await deployCommand(["redeploy", ...FLAGS(), "--yes", "--watch"], watch.io)).toBe(2);
    const watchOther = capture();
    expect(await deployCommand(["redeploy", ...FLAGS(), "--revision", "1", "--yes", "--watch"], watchOther.io)).toBe(2);
    expect(local.rollback).not.toHaveBeenCalled();
    const key = capture();
    expect(await deployCommand(["redeploy", ...FLAGS(), "--yes", "--idempotency-key", "retry-1"], key.io)).toBe(2);
    expect(key.err.join("\n")).toMatch(/--idempotency-key/);
    expect(local.restart).not.toHaveBeenCalled();
  });
});
