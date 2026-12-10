// `omega deploy --local-docker --managed --watch`: every redeploy of the watch goes through the managed revision
// deployer as a front cutover on the same port, and a failed candidate (the old revision keeps serving) leaves the watch running.
import { EventEmitter } from "node:events";
import { watch as watchDirectory } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const record = vi.hoisted(() => ({ value: undefined as unknown }));
vi.mock("@omega/agent-server", async (original) => ({
  ...await original<typeof import("@omega/agent-server")>(),
  checkDeployProject: vi.fn(),
  deployLocalDocker: vi.fn(),
  readLocalRecord: vi.fn(() => record.value)
}));
vi.mock("node:fs", async (original) => ({
  ...await original<typeof import("node:fs")>(),
  watch: vi.fn()
}));
const server = await import("@omega/agent-server");
const { deployCommand, deployHelp, parseDeployArgs, DEPLOY_FLAGS } = await import("./deploy-command.js");

const URL = "http://127.0.0.1:43123";
const managedRecord = (generation: number, live: number) => ({
  port: 43123, current: live, revisions: [{ revision: live, status: "live" }], managed: { receipt: { committedAdmissionGeneration: generation } }
});

function deployed(revision: number): import("@omega/agent-server").LocalDeployment {
  return {
    name: "demo", revision, previousRevision: revision === 1 ? null : revision - 1, url: URL, port: 43123,
    container: `demo-r${revision}`, image: `demo:r${revision}`, volume: "demo-data",
    tokenFile: "/project/.omega/deploy/local/demo/token", studioUrl: null,
    runtimeImage: "runtime:test", runtimeBuilt: false,
    bundle: { files: 1, sha256: "a".repeat(64), contentSha256: "b".repeat(64), excluded: [] },
    dependencies: null,
    sbom: { file: "/project/sbom.json", sha256: "c".repeat(64), runtimePackages: 0, projectPackages: 0 },
    entries: [{ id: "agent", status: "ready", error: null }]
  } as unknown as import("@omega/agent-server").LocalDeployment;
}

function commandHarness() {
  const io = { print: vi.fn<(line: string) => void>(), printError: vi.fn<(line: string) => void>(), env: {} };
  const previousInt = process.listeners("SIGINT");
  const watcher = new class extends EventEmitter {
    readonly close = vi.fn();
    ref(): this { return this; }
    unref(): this { return this; }
  }();
  vi.mocked(watchDirectory).mockReturnValue(watcher);
  return {
    io, close: watcher.close,
    start: () => deployCommand(["--local-docker", "--managed", "--watch", "--project", "/project"], io),
    change: () => {
      const call = vi.mocked(watchDirectory).mock.calls.at(-1) as unknown as readonly unknown[] | undefined;
      const listener = call?.[2] as ((event: string, filename: string) => void) | undefined;
      if (listener === undefined) throw new Error("command watcher has not started");
      listener("change", "agent.ts");
    },
    stop: () => { for (const listener of process.listeners("SIGINT")) if (!previousInt.includes(listener)) listener("SIGINT"); }
  };
}

const managedCalls = () => vi.mocked(server.deployLocalDocker).mock.calls.map(([options]) =>
  Object.hasOwn(options, "managedRevision") ? options.managedRevision : "unmanaged");

describe("omega deploy --local-docker --managed --watch", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    record.value = undefined;
    vi.mocked(watchDirectory).mockReset();
    vi.mocked(server.deployLocalDocker).mockReset();
    vi.mocked(server.checkDeployProject).mockReset().mockReturnValue({
      root: "/project", name: "demo", manifestPath: "/project/omega.agent.json", source: "init",
      entries: [{ id: "agent", kind: "agent", module: "agent.ts" }], thirdPartyDependencies: [],
      build: { systemPackages: [], dockerfileLines: [] }, buildKey: false, stages: []
    } as unknown as ReturnType<typeof server.checkDeployProject>);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); record.value = undefined; });

  it("WATCH-MANAGED-ACCEPTED: --watch takes --managed, and help no longer refuses it", () => {
    expect(parseDeployArgs(["--local-docker", "--managed", "--watch"])).toMatchObject({ action: "deploy", target: "local-docker", managed: true, watch: true });
    expect(parseDeployArgs(["--local-docker", "--watch", "--managed", "--port", "43123"])).toMatchObject({ managed: true, watch: true, port: 43123 });
    const managedHelp = DEPLOY_FLAGS.find((flag) => flag.names[0] === "--managed")?.help ?? "";
    expect(managedHelp).not.toMatch(/refused[^;]*--watch/);
    expect(managedHelp).toContain("with --watch, each redeploy is managed");
    expect(deployHelp()).not.toContain("--watch does not take --managed");
    expect(deployHelp()).toMatch(/--watch[^\n]*--managed|--managed[^\n]*--watch/);
  });

  it("WATCH-MANAGED-REDEPLOY-USES-MANAGED-PATH: the first deploy and each redeploy are managed front cutovers, at the generation the record last committed", async () => {
    const h = commandHarness();
    vi.mocked(server.deployLocalDocker)
      .mockImplementationOnce(async () => { record.value = managedRecord(1, 1); return deployed(1) })
      .mockImplementationOnce(async () => { record.value = managedRecord(2, 2); return deployed(2) });
    const done = h.start();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(managedCalls()).toEqual([{ frontCutover: true, expectedAdmissionGeneration: 0 }]);
      h.change();
      await vi.advanceTimersByTimeAsync(300);
      expect(managedCalls()).toEqual([{ frontCutover: true, expectedAdmissionGeneration: 0 }, { frontCutover: true, expectedAdmissionGeneration: 1 }]);
      expect(h.io.print).toHaveBeenCalledWith(`watch: deployed ${URL} revision 2`);
      h.stop();
      expect(await done).toBe(0);
      expect(h.io.print).toHaveBeenCalledWith(`watch: stopped; ${URL} keeps serving revision 2`);
    } finally { h.stop(); await done; }
  });

  it("WATCH-MANAGED-FAILED-CANDIDATE-RESTORES-AND-CONTINUES: a failed candidate reports the restore, keeps watching, and the next change redeploys managed", async () => {
    const h = commandHarness();
    const restored = "Revision 2 of demo did not become healthy: health check timed out Revision 1 is serving again.";
    vi.mocked(server.deployLocalDocker)
      .mockImplementationOnce(async () => { record.value = managedRecord(1, 1); return deployed(1) })
      // The deployer restored revision 1 as a second bootstrap: its record commits a new generation for the same revision.
      .mockImplementationOnce(async () => { record.value = managedRecord(2, 1); throw new server.LocalDeployError(restored, ""); })
      .mockImplementationOnce(async () => { record.value = managedRecord(3, 3); return deployed(3) });
    const done = h.start();
    try {
      await vi.advanceTimersByTimeAsync(0);
      h.change();
      await vi.advanceTimersByTimeAsync(300);
      expect(h.io.printError).toHaveBeenCalledWith(restored);
      expect(h.close).not.toHaveBeenCalled();
      expect(h.io.print.mock.calls.flat().join("\n")).not.toContain("watch: stopped;");
      h.change();
      await vi.advanceTimersByTimeAsync(300);
      expect(managedCalls()).toEqual([{ frontCutover: true, expectedAdmissionGeneration: 0 }, { frontCutover: true, expectedAdmissionGeneration: 1 },
        { frontCutover: true, expectedAdmissionGeneration: 2 }]);
      expect(watchDirectory).toHaveBeenCalledTimes(1);
      h.stop();
      expect(await done).toBe(0);
      expect(h.io.print).toHaveBeenCalledWith(`watch: stopped; ${URL} keeps serving revision 3`);
    } finally { h.stop(); await done; }
  });

  it("WATCH-MANAGED-FAILED-CANDIDATE-RESTORES-AND-CONTINUES: stopped after a failed candidate, the watch reports the restored revision", async () => {
    const h = commandHarness();
    vi.mocked(server.deployLocalDocker)
      .mockImplementationOnce(async () => { record.value = managedRecord(1, 1); return deployed(1) })
      .mockImplementationOnce(async () => { record.value = managedRecord(2, 1); throw new server.LocalDeployError("Revision 2 of demo did not start: exit 1 Revision 2 was removed. Revision 1 is serving again.", ""); });
    const done = h.start();
    try {
      await vi.advanceTimersByTimeAsync(0);
      h.change();
      await vi.advanceTimersByTimeAsync(300);
      h.stop();
      expect(await done).toBe(0);
      expect(h.io.print).toHaveBeenCalledWith(`watch: stopped; ${URL} keeps serving revision 1`);
    } finally { h.stop(); await done; }
  });
});
