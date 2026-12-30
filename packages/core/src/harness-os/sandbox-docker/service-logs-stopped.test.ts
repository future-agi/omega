/** C01322: stopped container logs obey the same per-stream tail cap as live logs. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SandboxWorkspace } from "../sandbox/index.js";
import { DEFAULT_SERVICE_MAX_LOG_BYTES } from "../sandbox/service-support.js";
import type { ResolvedContainerPolicy } from "./run-args.js";
import { ContainerServiceManager } from "./service.js";
import type { ContainerWorkspaceRegistryRecord } from "./workspace-fs.js";

const runtime = vi.hoisted(() => ({
  stdout: "",
  stderr: "",
  removed: false,
  calls: [] as string[][]
}));

// Exercise startService, live captureLogs, stopService/terminate and retained reads without Docker.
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
      queueMicrotask(() => {
        switch (args[0]) {
          case "image": // what the image sets for Go's build files: nothing
            child.stdout.emit("data", Buffer.from("[]\n"));
            break;
          case "port":
            child.stdout.emit("data", Buffer.from("127.0.0.1:45678\n"));
            break;
          case "logs":
            child.stdout.emit("data", Buffer.from(runtime.stdout, "utf8"));
            child.stderr.emit("data", Buffer.from(runtime.stderr, "utf8"));
            break;
          case "stop":
            break;
          case "rm":
            runtime.removed = true;
            break;
          default:
            throw new Error(`Unexpected container command: ${args[0]}`);
        }
        child.emit("close", 0);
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
  inspectOwnedWorkspaceContainer: vi.fn(async () => runtime.removed ? "absent" : "owned")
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
  id: "service-logs-workspace",
  rootDir: "/tmp/service-logs-workspace",
  providerId: "service-logs-provider",
  createdAt: "2026-01-01T00:00:00.000Z"
};
const registry: ContainerWorkspaceRegistryRecord = {
  workspace,
  id: workspace.id,
  rootDir: workspace.rootDir,
  providerId: workspace.providerId,
  runtimeProviderId: workspace.providerId,
  ownershipNonce: "service-logs-ownership",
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

async function start(stdout: string, stderr: string): Promise<ContainerServiceManager> {
  runtime.stdout = stdout;
  runtime.stderr = stderr;
  const manager = new ContainerServiceManager(policy.binaryPath, policy, "container");
  await manager.startService(workspace, registry, workspace.rootDir, {
    id: "web", command: "fake-server", ports: [{ containerPort: 8080 }]
  });
  return manager;
}

beforeEach(() => {
  runtime.stdout = "";
  runtime.stderr = "";
  runtime.removed = false;
  runtime.calls.length = 0;
});

describe("C01322 stopped container service logs", () => {
  it.each([
    { maxBytes: 1, stdout: "9", stderr: "E" },
    { maxBytes: 3, stdout: "789", stderr: "CDE" },
    { maxBytes: 5, stdout: "56789", stderr: "ABCDE" }
  ])("bounds each stream independently at $maxBytes bytes after terminate", async ({ maxBytes, stdout, stderr }) => {
    const manager = await start("0123456789", "ABCDE");
    const expected = { stdout, stderr, truncated: true };
    expect(await manager.serviceLogs(workspace, "web", { maxBytes })).toEqual(expected);
    expect((await manager.stopService(workspace, "web")).status).toBe("killed");
    expect(runtime.removed).toBe(true);
    const callsAfterStop = runtime.calls.length;
    for (let read = 0; read < 2; read += 1) {
      const logs = await manager.serviceLogs(workspace, "web", { maxBytes });
      expect(logs).toEqual(expected);
      expect(Buffer.byteLength(logs.stdout, "utf8")).toBeLessThanOrEqual(maxBytes);
      expect(Buffer.byteLength(logs.stderr, "utf8")).toBeLessThanOrEqual(maxBytes);
    }
    // A small read must not shrink the saved capture or mark it truncated in place.
    expect(await manager.serviceLogs(workspace, "web", { maxBytes: 10 })).toEqual({
      stdout: "0123456789", stderr: "ABCDE", truncated: false
    });
    expect(await manager.serviceLogs(workspace, "web")).toEqual({
      stdout: "0123456789", stderr: "ABCDE", truncated: false
    });
    expect(runtime.calls).toHaveLength(callsAfterStop);
  });

  it.each([
    { stdout: "abcdef", stderr: "x", expectedOut: "def", expectedErr: "x" },
    { stdout: "x", stderr: "abcdef", expectedOut: "x", expectedErr: "def" }
  ])("flags truncation when only one retained stream exceeds the cap: $stdout / $stderr", async (sample) => {
    const manager = await start(sample.stdout, sample.stderr);
    await manager.stopService(workspace, "web");
    expect(await manager.serviceLogs(workspace, "web", { maxBytes: 3 })).toEqual({
      stdout: sample.expectedOut, stderr: sample.expectedErr, truncated: true
    });
  });

  it.each([
    { maxBytes: 1, stdout: "Z", stderr: "Q" },
    { maxBytes: 2, stdout: "�Z", stderr: "�Q" },
    { maxBytes: 3, stdout: "��Z", stderr: "��Q" },
    { maxBytes: 4, stdout: "€Z", stderr: "���Q" },
    { maxBytes: 5, stdout: ":€Z", stderr: "🙂Q" }
  ])("matches live UTF-8 tail decoding at $maxBytes bytes", async ({ maxBytes, stdout, stderr }) => {
    const manager = await start("prefix:€Z", "prefix:🙂Q");
    // The pinned live ring slices bytes, not characters: split leading sequences become U+FFFD.
    // These literal expectations preserve live behavior, not an unsupported UTF-8-safe guarantee.
    const expected = { stdout, stderr, truncated: true };
    expect(await manager.serviceLogs(workspace, "web", { maxBytes })).toEqual(expected);
    await manager.stopService(workspace, "web");
    expect(await manager.serviceLogs(workspace, "web", { maxBytes })).toEqual(expected);
    expect(await manager.serviceLogs(workspace, "web", { maxBytes })).toEqual(expected);
    expect(await manager.serviceLogs(workspace, "web")).toEqual({
      stdout: "prefix:€Z", stderr: "prefix:🙂Q", truncated: false
    });
  });

  it.each(["stdout", "stderr"] as const)("preserves earlier capture overflow on %s even for a larger read", async (stream) => {
    const text = "x".repeat(DEFAULT_SERVICE_MAX_LOG_BYTES) + "END";
    const manager = await start(stream === "stdout" ? text : "", stream === "stderr" ? text : "");
    await manager.stopService(workspace, "web");
    expect(await manager.serviceLogs(workspace, "web", { maxBytes: 3 })).toEqual({
      stdout: stream === "stdout" ? "END" : "",
      stderr: stream === "stderr" ? "END" : "",
      truncated: true
    });
    expect(await manager.serviceLogs(workspace, "web", { maxBytes: text.length })).toEqual({
      stdout: stream === "stdout" ? text.slice(-DEFAULT_SERVICE_MAX_LOG_BYTES) : "",
      stderr: stream === "stderr" ? text.slice(-DEFAULT_SERVICE_MAX_LOG_BYTES) : "",
      truncated: true
    });
  });

  it("keeps empty streams untruncated", async () => {
    const manager = await start("", "");
    await manager.stopService(workspace, "web");
    expect(await manager.serviceLogs(workspace, "web", { maxBytes: 1 })).toEqual({
      stdout: "", stderr: "", truncated: false
    });
  });

  it("retains live cap normalization for fractional and invalid limits", async () => {
    const manager = await start("abcd", "wxyz");
    await manager.stopService(workspace, "web");
    expect(await manager.serviceLogs(workspace, "web", { maxBytes: 1.9 })).toEqual({
      stdout: "d", stderr: "z", truncated: true
    });
    for (const maxBytes of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(await manager.serviceLogs(workspace, "web", { maxBytes })).toEqual({
        stdout: "abcd", stderr: "wxyz", truncated: false
      });
    }
  });
});
