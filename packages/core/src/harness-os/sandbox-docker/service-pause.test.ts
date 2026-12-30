/**
 * fisbx-corepause: the container provider's pause keeps service containers (`stop`, never `rm`) and
 * resume `start`s the same containers again, re-resolving their loopback host ports. Destroy while
 * paused still removes the kept containers. No Docker: the CLI boundary is simulated.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SandboxWorkspace } from "../sandbox/index.js";
import type { ResolvedContainerPolicy } from "./run-args.js";
import { ContainerServiceManager } from "./service.js";
import type { ContainerWorkspaceRegistryRecord } from "./workspace-fs.js";

const runtime = vi.hoisted(() => ({
  hostPort: 45678,
  startExit: 0,
  removed: new Set<string>(),
  calls: [] as string[][]
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { EventEmitter } = await import("node:events");
  return {
    ...actual,
    spawn: vi.fn((_binary: string, args: string[]) => {
      runtime.calls.push([...args]);
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: vi.fn()
      });
      let code = 0;
      queueMicrotask(() => {
        switch (args[0]) {
          case "image": // what the image sets for Go's build files: nothing
            child.stdout.emit("data", Buffer.from("[]\n"));
            break;
          case "port":
            child.stdout.emit("data", Buffer.from(`127.0.0.1:${runtime.hostPort}\n`));
            break;
          case "logs":
            child.stdout.emit("data", Buffer.from("served 3 requests\n"));
            break;
          case "stop":
            break;
          case "start":
            code = runtime.startExit;
            if (code !== 0) child.stderr.emit("data", Buffer.from("cannot start container\n"));
            break;
          case "rm":
            runtime.removed.add(args.at(-1)!);
            break;
          default:
            throw new Error(`Unexpected container command: ${args[0]}`);
        }
        child.emit("close", code);
      });
      return child;
    })
  };
});

vi.mock("./container-exec.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./container-exec.js")>(),
  runContainer: vi.fn(async () => ({
    stdout: "a".repeat(64), stderr: "", exitCode: 0, spawnFailed: false, timedOut: false
  })),
  inspectOwnedWorkspaceContainer: vi.fn(async (_b: string, _e: unknown, id: string) => runtime.removed.has(id) ? "absent" : "owned")
}));

// The network of a workspace's services has its own tests (service-network.test.ts).
vi.mock("./service-network.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./service-network.js")>(),
  ServiceNetworks: class {
    join = async () => ({ networkId: "b".repeat(64), leave: async () => undefined });
    close = async () => undefined;
  }
}));

vi.mock("../sandbox/service-support.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../sandbox/service-support.js")>(),
  probeReachable: vi.fn(async () => ({ reachable: true }))
}));

const workspace: SandboxWorkspace = {
  id: "service-pause-workspace",
  rootDir: "/tmp/service-pause-workspace",
  providerId: "service-pause-provider",
  createdAt: "2026-01-01T00:00:00.000Z"
};
const registry: ContainerWorkspaceRegistryRecord = {
  workspace,
  id: workspace.id,
  rootDir: workspace.rootDir,
  providerId: workspace.providerId,
  runtimeProviderId: workspace.providerId,
  ownershipNonce: "service-pause-ownership",
  device: "1",
  inode: "2",
  parentDir: "/tmp",
  ownershipScope: "local",
  state: "active"
};
const policy: ResolvedContainerPolicy = {
  binaryPath: "fake-container",
  image: "fake-service:test",
  network: "none",
  memory: "128m",
  cpus: "1",
  pidsLimit: 64,
  readOnlyRootfs: true,
  tmpfsSize: "16m",
  capDropAll: true,
  noNewPrivileges: true
};
const CONTAINER_ID = "a".repeat(64);

describe("container service manager: pause keeps the containers", () => {
  let manager: ContainerServiceManager;

  beforeEach(async () => {
    runtime.hostPort = 45678;
    runtime.startExit = 0;
    runtime.removed.clear();
    runtime.calls.length = 0;
    manager = new ContainerServiceManager(policy.binaryPath, policy, "container");
    const started = await manager.startService(workspace, registry, workspace.rootDir, {
      id: "web",
      command: "node",
      ports: [{ containerPort: 3000, protocol: "http" }]
    });
    expect(started).toMatchObject({ status: "running", ports: [{ hostPort: 45678 }] });
    runtime.calls.length = 0;
  });

  const verbs = () => runtime.calls.map((args) => args[0]);

  it("pause stops without removing; resume starts the SAME container and re-resolves the host port", async () => {
    await manager.pauseAll(workspace);
    expect(runtime.calls).toContainEqual(["stop", "-t", "3", CONTAINER_ID]);
    expect(verbs()).not.toContain("rm");
    expect((await manager.listServices(workspace))[0]).toMatchObject({ id: "web", status: "killed" });

    await manager.pauseAll(workspace); // idempotent: nothing running, nothing stopped twice
    expect(verbs().filter((v) => v === "stop")).toHaveLength(1);

    runtime.hostPort = 45999; // the runtime may hand out a different loopback port after a start
    runtime.calls.length = 0;
    await manager.resumeAll(workspace);
    expect(runtime.calls).toContainEqual(["start", CONTAINER_ID]);
    expect(verbs()).not.toContain("run");
    const [resumed] = await manager.listServices(workspace);
    expect(resumed).toMatchObject({ id: "web", status: "running", ports: [{ containerPort: 3000, hostPort: 45999, url: "http://127.0.0.1:45999" }] });
    expect(resumed!.stoppedAt).toBeUndefined();

    await manager.resumeAll(workspace); // idempotent: a running service is not started again
    expect(verbs().filter((v) => v === "start")).toHaveLength(1);
  });

  it("keeps the last logs readable while paused, and skips a service whose container is already gone", async () => {
    await manager.pauseAll(workspace);
    expect((await manager.serviceLogs(workspace, "web")).stdout).toContain("served 3 requests");

    const other = new ContainerServiceManager(policy.binaryPath, policy, "container");
    await other.startService(workspace, registry, workspace.rootDir, { id: "gone", command: "node", ports: [{ containerPort: 3000 }] });
    runtime.removed.add(CONTAINER_ID); // the runtime lost it before the pause
    runtime.calls.length = 0;
    await other.pauseAll(workspace);
    expect(runtime.calls.map((args) => args[0])).not.toContain("stop");
    expect((await other.listServices(workspace))[0]).toMatchObject({ id: "gone", status: "exited" });
    await other.resumeAll(workspace); // nothing kept, nothing started
    expect(runtime.calls.map((args) => args[0])).not.toContain("start");
  });

  it("destroy while paused removes the kept container", async () => {
    await manager.pauseAll(workspace);
    runtime.calls.length = 0;
    await manager.stopAll(workspace);
    expect(runtime.calls).toContainEqual(["rm", "-f", CONTAINER_ID]);
    expect(runtime.removed.has(CONTAINER_ID)).toBe(true);
    expect(await manager.listServices(workspace)).toEqual([]);
  });

  it("a kept container that will not start is removed and reported exited, so a fresh start can take its name", async () => {
    await manager.pauseAll(workspace);
    runtime.startExit = 1;
    await manager.resumeAll(workspace);
    expect(runtime.removed.has(CONTAINER_ID)).toBe(true);
    const [record] = await manager.listServices(workspace);
    expect(record).toMatchObject({ id: "web", status: "exited" });
    expect(record!.detail).toContain("cannot start container");
  });
});
