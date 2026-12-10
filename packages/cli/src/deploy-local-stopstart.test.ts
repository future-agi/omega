// `omega deploy stop|start --local-docker`: the CLI form. The deployer is replaced by a synthetic seam; its own
// behaviour (fenced stop/resume, delivery guard) is covered in agent-server's local-docker-stop.test.ts.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveRevisionUnproven, LocalDeployError } from "@omega/agent-server";
import { deployCommand, deployHelp, managementUsage, parseDeployArgs } from "./deploy-command.js";

const local = vi.hoisted(() => ({ stop: vi.fn(), resume: vi.fn(), read: vi.fn() }));
vi.mock("@omega/agent-server", async () => ({
  ...await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"),
  stopLocalDocker: local.stop, resumeLocalDocker: local.resume, readLocalRecord: local.read
}));

let dir: string;
let fetchSpy: { readonly mock: { readonly calls: readonly unknown[] } };
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-local-stopstart-cli-"));
  local.stop.mockReset(); local.resume.mockReset(); local.read.mockReset();
  local.stop.mockResolvedValue({ complete: true, replicas: [{ id: "synthetic-container", outcome: "stopped", attempts: 1 }] });
  local.resume.mockResolvedValue({ complete: true, replicas: [{ id: "synthetic-container", outcome: "resumed", attempts: 1 }] });
  local.read.mockReturnValue({ name: "sample", port: 18100 });
  fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network"));
});
afterEach(async () => {
  const networkCalls = fetchSpy.mock.calls.length;
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
  expect(networkCalls).toBe(0);
});

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}
const FLAGS = () => ["--local-docker", "--project", dir, "--name", "sample"];

describe("omega deploy stop|start --local-docker (CLI)", () => {
  it("stop --local-docker calls stopLocalDocker with the project root and name", async () => {
    const run = capture();
    expect(await deployCommand(["stop", ...FLAGS(), "--yes"], run.io)).toBe(0);
    expect(local.stop).toHaveBeenCalledTimes(1);
    expect(local.stop.mock.calls[0]![0]).toMatchObject({ projectRoot: dir, name: "sample" });
    expect(local.resume).not.toHaveBeenCalled();
    expect(run.out.join("\n")).toContain("Stopped sample");
  });

  it("start --local-docker resumes and prints the URL", async () => {
    const run = capture();
    expect(await deployCommand(["start", ...FLAGS()], run.io)).toBe(0);
    expect(local.resume).toHaveBeenCalledTimes(1);
    expect(local.resume.mock.calls[0]![0]).toMatchObject({ projectRoot: dir, name: "sample" });
    expect(local.stop).not.toHaveBeenCalled();
    expect(run.out.join("\n")).toContain("http://127.0.0.1:18100");
  });

  it("stop and start --local-docker print one JSON document with --json", async () => {
    for (const verb of ["stop", "start"]) {
      const run = capture();
      expect(await deployCommand([verb, ...FLAGS(), "--yes", "--json"], run.io)).toBe(0);
      expect(JSON.parse(run.out.join("\n"))).toMatchObject({ deployment: "sample", [verb === "stop" ? "stopped" : "started"]: true });
    }
  });

  it("stop --local-docker on an unmanaged deployment names --managed and runs no docker command", async () => {
    local.stop.mockRejectedValue(new LocalDeployError("emergency stop needs a managed deployment (managedRevision)"));
    const run = capture();
    expect(await deployCommand(["stop", ...FLAGS(), "--yes"], run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("--managed");
    expect(run.out).toEqual([]);
  });

  it("STOP-UNMANAGED-NEEDS-YES: stop --local-docker on an unmanaged deployment without --yes exits 2 before stopLocalDocker runs", async () => {
    local.read.mockReturnValue({ name: "sample", port: 18100 }); // no `managed` field
    const run = capture();
    expect(await deployCommand(["stop", ...FLAGS()], run.io)).toBe(2);
    expect(run.err.join("\n")).toContain("--yes");
    expect(local.stop).not.toHaveBeenCalled();
  });

  it("stop --local-docker without --yes refuses before any request", async () => {
    const run = capture();
    const code = await deployCommand(["stop", ...FLAGS()], run.io);
    expect(code).toBe(2);
    expect(run.err.join("\n")).toContain("--yes");
    expect(local.stop).not.toHaveBeenCalled();
  });

  it("stop and start are refused without --local-docker or a control plane", () => {
    for (const verb of ["stop", "start"]) {
      expect(() => parseDeployArgs([verb], "/", {})).toThrow("--local-docker");
      expect(() => parseDeployArgs([verb, "--control-plane", "https://cp.example", "--name", "sample", "--token-file", "/synthetic/token"], "/", {})).toThrow("--local-docker");
    }
  });

  it("STOP-START-UNPROVEN-BOOT: a managed stop or start refused because the recorded container is not proven this deployment's exits 2 with the fixed refusal", async () => {
    const refusal = "Stop of sample was refused: the managed container recorded for live revision 1 cannot be verified as this deployment's; nothing was run in it, stopped or started.";
    for (const verb of ["stop", "start"] as const) {
      (verb === "stop" ? local.stop : local.resume).mockRejectedValue(new LiveRevisionUnproven(refusal, 1));
      for (const json of [false, true]) {
        const run = capture();
        expect(await deployCommand([verb, ...FLAGS(), "--yes", ...(json ? ["--json"] : [])], run.io)).toBe(2);
        expect(run.err.join("\n")).toContain(refusal);
        expect(run.out).toEqual([]);
      }
    }
  });

  it("an incomplete stop or start delivery exits 1 and says to run it again", async () => {
    local.stop.mockResolvedValue({ complete: false, replicas: [{ id: "synthetic-container", outcome: "unknown", attempts: 2 }] });
    const run = capture();
    expect(await deployCommand(["stop", ...FLAGS(), "--yes"], run.io)).toBe(1);
    expect(run.err.join("\n")).toMatch(/not confirmed|run .*again/i);
  });

  it("the usage and help list stop and start", () => {
    for (const verb of ["stop", "start"] as const) {
      expect(managementUsage(verb)).toContain(`omega deploy ${verb} --local-docker`);
      expect(deployHelp()).toContain(`omega deploy ${verb} --local-docker`);
    }
  });
});
