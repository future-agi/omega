import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";

// The deployer is replaced by a recorder: flags, the confirmation and the output are checked, with no Docker and no network.
const fake = vi.hoisted(() => ({ calls: [] as unknown[], result: undefined as unknown, error: undefined as unknown }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return { ...actual, restartLocalDocker: async (options: unknown) => {
    fake.calls.push(options);
    if (fake.error !== undefined) throw fake.error;
    return fake.result;
  } };
});

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-local-restart-cli-")));
  fake.calls = []; fake.error = undefined;
  fake.result = { name: "sample", revision: 2, container: "abcdef012345", url: "http://127.0.0.1:43123", drainTimeoutS: 30 };
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (text: string) => { out.push(text); }, printError: (text: string) => { err.push(text); }, env: {} } };
}
const flags = () => ["--local-docker", "--project", root, "--name", "sample"];

describe("omega deploy restart --local-docker", () => {
  it("restart --local-docker restarts the recorded live container and prints the revision and URL", async () => {
    const run = capture();
    expect(await deployCommand(["restart", ...flags(), "--yes"], run.io)).toBe(0);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toMatchObject({ projectRoot: root, name: "sample" });
    expect(run.out.join("\n")).toMatch(/Restarted sample: revision 2 .*http:\/\/127\.0\.0\.1:43123/);
    const json = capture();
    expect(await deployCommand(["restart", ...flags(), "--yes", "--json"], json.io)).toBe(0);
    expect(JSON.parse(json.out.join("\n"))).toEqual({ deployment: "sample", revision: 2, container: "abcdef012345", url: "http://127.0.0.1:43123", restarted: true });
  });

  it("restart --local-docker without --yes refuses before the deployer is called", async () => {
    const run = capture();
    expect(await deployCommand(["restart", ...flags()], run.io)).toBe(2);
    expect(run.err.join("\n")).toMatch(/--yes/);
    expect(fake.calls).toEqual([]);
  });

  it("restart --local-docker with no deployment says there is none and exits 1", async () => {
    fake.result = undefined;
    const run = capture();
    expect(await deployCommand(["restart", ...flags(), "--yes"], run.io)).toBe(1);
    expect(run.err.join("\n")).toMatch(/No local Docker deployment named sample/);
  });

  it("restart --local-docker prints the deployer's refusal and exits 1", async () => {
    fake.error = new Error("A managed deployment cannot be restarted in place; use omega deploy rollback or omega deploy --local-docker --managed.");
    const run = capture();
    expect(await deployCommand(["restart", ...flags(), "--yes"], run.io)).toBe(1);
    expect(run.err.join("\n")).toMatch(/managed deployment cannot be restarted/);
  });

  it("restart is documented for --local-docker, and still needs a target", () => {
    expect(deployHelp()).toContain("omega deploy restart --local-docker");
    expect(() => parseDeployArgs(["restart", "--name", "sample", "--yes"], "/", {})).toThrow(/--local-docker|--control-plane/);
  });

  // Replaced (L3-redeploy): redeploy --local-docker used to be refused here; it now serves a recorded revision again
  // (deploy-local-redeploy.test.ts).
  it("redeploy --local-docker is accepted, no longer refused for a control plane", () => {
    expect(() => parseDeployArgs(["redeploy", ...flags(), "--yes"], "/", {})).not.toThrow();
  });
});
