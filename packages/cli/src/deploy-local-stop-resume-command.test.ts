// After `omega deploy stop --local-docker`: what the stop did, and the resume command status prints (--project and --name where
// they are not the defaults). It carries no --yes where start asks for it (an emergency stop, or another actor's, held by the
// record or acknowledged by a replica): it says so instead, so the stop is reviewed first.
// The deployer is replaced by a synthetic seam, as in deploy-local-stopstart.test.ts.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";

const local = vi.hoisted(() => ({ stop: vi.fn(), read: vi.fn() }));
vi.mock("@omega/agent-server", async () => ({
  ...await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"),
  stopLocalDocker: local.stop, readLocalRecord: local.read
}));

const studioStop = { at: "2026-11-20T00:00:00.000Z", by: "studio-operator", reason: "incident 7", cancelInFlight: true };
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-local-stop-resume-"));
  local.stop.mockReset(); local.read.mockReset();
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network"));
});
afterEach(async () => { vi.restoreAllMocks(); await rm(dir, { recursive: true, force: true }); });

async function stop(): Promise<string> {
  const out: string[] = [];
  expect(await deployCommand(["stop", "--local-docker", "--project", dir, "--name", "sample", "--yes"],
    { print: (line) => { out.push(line); }, printError: () => undefined, env: {} })).toBe(0);
  // The run-control summary follows the stop's own line: a first stop is applied, a kept stop a noop.
  expect(out).toHaveLength(2); expect(["Stopped by you.", "Already stopped."]).toContain(out[1]);
  return out[0]!;
}

const MANAGED = { containerId: "f".repeat(64) };
const RESUME = () => `Resume it with: omega deploy start --local-docker --project ${dir} --name sample`;
it("a replica's emergency stop: the resume command carries no --yes and says start asks for it", async () => {
  local.read.mockReturnValue({ name: "sample", port: 18100, managed: MANAGED, stopped: null });
  local.stop.mockResolvedValue({ complete: true, replicas: [{ id: "synthetic-container", outcome: "stopped", attempts: 1, state: studioStop }] });
  expect(await stop()).toBe(`Stopped sample (new runs refused; the container keeps running). ${RESUME()} (start asks for --yes to clear this stop)`);
});
it("a managed first stop: what it did, and the resume command status prints (--project and --name)", async () => {
  local.read.mockReturnValue({ name: "sample", port: 18100, managed: MANAGED, stopped: null });
  local.stop.mockResolvedValue({ complete: true, replicas: [{ id: "synthetic-container", outcome: "stopped", attempts: 1 }] });
  expect(await stop()).toBe(`Stopped sample (new runs refused; the container keeps running). ${RESUME()}`);
});
it("an unmanaged first stop says its container is stopped", async () => {
  local.read.mockReturnValue({ name: "sample", port: 18100, stopped: null });
  local.stop.mockResolvedValue({ complete: true, replicas: [{ id: "synthetic-container", outcome: "stopped", attempts: 1 }] });
  expect(await stop()).toBe(`Stopped sample (its container is stopped). ${RESUME()}`);
});
it("a second stop while stopped says the deployment was already stopped, by whom and when, and that the stop is kept", async () => {
  local.read.mockReturnValue({ name: "sample", port: 18100, managed: MANAGED, stopped: { at: studioStop.at, by: "omega deploy", cancelInFlight: false } });
  local.stop.mockResolvedValue({ complete: true, replicas: [{ id: "synthetic-container", outcome: "stopped", attempts: 1 }] });
  expect(await stop()).toBe(`sample was already stopped at ${studioStop.at} by omega deploy (the command line); that stop is kept. ${RESUME()}`);
});
it("a stop over another actor's recorded stop keeps it, and its resume command says start asks for --yes", async () => {
  local.read.mockReturnValue({ name: "sample", port: 18100, managed: MANAGED, stopped: { ...studioStop, cancelInFlight: false } });
  local.stop.mockResolvedValue({ complete: true, replicas: [{ id: "synthetic-container", outcome: "stopped", attempts: 1 }] });
  expect(await stop()).toBe(`sample was already stopped at ${studioStop.at} by studio-operator; that stop is kept. ${RESUME()} (start asks for --yes to clear this stop)`);
});
