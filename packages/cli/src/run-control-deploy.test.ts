// `omega deploy stop|start --local-docker` with run control: --reason and --emergency reach the deployer's stop request, and
// each verb prints the run-control summary line beside its existing text (and `control` in --json). The deployer is a seam.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand, managementUsage } from "./deploy-command.js";

const local = vi.hoisted(() => ({ stop: vi.fn(), resume: vi.fn(), read: vi.fn() }));
vi.mock("@omega/agent-server", async () => ({
  ...await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"),
  stopLocalDocker: local.stop, resumeLocalDocker: local.resume, readLocalRecord: local.read
}));

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-run-control-deploy-"));
  local.stop.mockReset(); local.resume.mockReset(); local.read.mockReset();
  local.stop.mockResolvedValue({ complete: true, replicas: [{ id: "synthetic-container", outcome: "stopped", attempts: 1 }] });
  local.resume.mockResolvedValue({ complete: true, replicas: [{ id: "synthetic-container", outcome: "resumed", attempts: 1 }] });
  local.read.mockReturnValue({ name: "sample", port: 18100 });
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}
const FLAGS = () => ["--local-docker", "--project", dir, "--name", "sample"];

describe("omega deploy stop|start --local-docker: run control", () => {
  it("RCD-01 stop --emergency --reason sends both to the deployer and prints the summary after the existing line", async () => {
    const run = capture();
    expect(await deployCommand(["stop", ...FLAGS(), "--yes", "--emergency", "--reason", "db migration"], run.io)).toBe(0);
    expect(local.stop.mock.calls[0]![0]).toMatchObject({ projectRoot: dir, name: "sample", request: { by: "omega deploy", reason: "db migration", cancelInFlight: true } });
    expect(run.out[0]).toContain("Stopped sample");
    expect(run.out[1]).toBe("Stopped by you: db migration");
  });
  it("RCD-02 a plain stop sends neither field and --json adds the control record", async () => {
    const run = capture();
    expect(await deployCommand(["stop", ...FLAGS(), "--yes", "--json"], run.io)).toBe(0);
    expect(local.stop.mock.calls[0]![0].request).toEqual({ by: "omega deploy" });
    expect(run.out).toHaveLength(1);
    const parsed = JSON.parse(run.out[0]!) as Record<string, unknown>;
    expect(parsed).toMatchObject({ deployment: "sample", stopped: true, url: "http://127.0.0.1:18100" });
    expect(parsed.control).toMatchObject({ schema: "omega.run-control/v1", scope: "deployment", target: "sample", action: "stop",
      actor: { kind: "operator", display: "omega deploy" }, result: { status: "applied" } });
  });
  it("RCD-03 the cancelled-run count comes from a record the deployer returns", async () => {
    local.stop.mockResolvedValue({ complete: true, replicas: [{ id: "synthetic-container", outcome: "stopped", attempts: 1 }],
      control: { schema: "omega.run-control/v1", scope: "deployment", target: "sample", action: "emergency_stop", actor: { kind: "operator", display: "omega deploy" },
        reason: "db migration", at: "2026-11-29T10:00:00.000Z", result: { status: "applied", affected: [
          { runId: "a", from: "running", to: "cancelled" }, { runId: "b", from: "queued", to: "cancelled" }] } } });
    const run = capture();
    expect(await deployCommand(["stop", ...FLAGS(), "--yes", "--emergency", "--reason", "db migration"], run.io)).toBe(0);
    expect(run.out[1]).toBe("Stopped by you: db migration (2 runs cancelled)");
  });
  it("RCD-04 a stop of a stopped deployment keeps that stop and its record is a noop", async () => {
    local.read.mockReturnValue({ name: "sample", port: 18100, stopped: { at: "2026-11-19T10:00:00.000Z", by: "omega deploy", cancelInFlight: false } });
    const run = capture();
    expect(await deployCommand(["stop", ...FLAGS(), "--yes", "--json"], run.io)).toBe(0);
    expect((JSON.parse(run.out[0]!) as { control: { result: unknown } }).control.result).toEqual({ status: "noop" });
  });
  it("RCD-05 start prints Resumed by you after the URL line and --json adds the record", async () => {
    local.read.mockReturnValue({ name: "sample", port: 18100, stopped: { at: "2026-11-19T10:00:00.000Z", by: "omega deploy", cancelInFlight: false } });
    const run = capture();
    expect(await deployCommand(["start", ...FLAGS()], run.io)).toBe(0);
    expect(run.out[0]).toBe("Started sample: http://127.0.0.1:18100");
    expect(run.out[1]).toBe("Resumed by you.");
    const json = capture();
    expect(await deployCommand(["start", ...FLAGS(), "--json"], json.io)).toBe(0);
    expect((JSON.parse(json.out[0]!) as { control: unknown }).control).toMatchObject({ scope: "deployment", target: "sample", action: "resume", result: { status: "applied" } });
  });
  it("RCD-06 --emergency is for stop, and a reason the run-control model refuses is refused before the deployer runs", async () => {
    const start = capture();
    expect(await deployCommand(["start", ...FLAGS(), "--emergency"], start.io)).not.toBe(0);
    expect(start.err.join("\n")).toContain("--emergency");
    const long = capture();
    expect(await deployCommand(["stop", ...FLAGS(), "--yes", "--reason", "x".repeat(281)], long.io)).not.toBe(0);
    expect(long.err.join("\n")).toContain("280");
    expect(local.stop).not.toHaveBeenCalled(); expect(local.resume).not.toHaveBeenCalled();
  });
  it("RCD-07 the usage lists the new flags", () => {
    expect(managementUsage("stop")).toBe("omega deploy stop --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--emergency] [--reason <text>] --yes [--json]");
    expect(managementUsage("start")).toBe("omega deploy start --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--reason <text>] [--yes] [--json]");
  });
});
