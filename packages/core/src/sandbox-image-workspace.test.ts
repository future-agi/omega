import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildRunArgs,
  ContainerSandboxError,
  createContainerSandboxProvider,
  type ResolvedContainerPolicy
} from "./harness-os-sandbox-docker.js";

const dockerPage = readFileSync(new URL("../../../docs/public-docs/deploy/docker.md", import.meta.url), "utf8");
const sandboxImage = readFileSync(new URL("../../../docker/sandbox.Dockerfile", import.meta.url), "utf8");
const image = "omega-agent-sandbox:latest";
const hostProcess = process;

// This is the documented harness config fragment, not a second set of test-only defaults.
function rootMappedConfig(): { sandbox: string; container: { image: string; user: string } } {
  const block = dockerPage.match(/<!-- sandbox-root-mapped-workspace -->\s*<!-- include: [^\s]+ -->\s*```json\s*([\s\S]*?)\s*```/u);
  expect(block, "Docker page must show the explicit root-mapped workspace override").not.toBeNull();
  return JSON.parse(block![1]!);
}

function runArgs(policy: ResolvedContainerPolicy): string[] {
  return buildRunArgs(policy, {
    containerName: "sandbox-image-workspace",
    workspaceId: "workspace-test",
    providerId: "provider-test",
    ownershipNonce: "ownership-test",
    launchNonce: "launch-test",
    workspaceHostRoot: "/private/host-workspace",
    containerWorkdir: "/workspace",
    network: "none",
    envArgs: [],
    command: "sh",
    commandArgs: ["-c", "printf result > result.txt"]
  });
}

function assertMountAndIsolation(args: string[]): void {
  expect(args.slice(args.indexOf("-v"), args.indexOf("-v") + 4)).toEqual([
    "-v", "/private/host-workspace:/workspace", "-w", "/workspace"
  ]);
  expect(args.slice(args.indexOf("--cap-drop"), args.indexOf("--cap-drop") + 2)).toEqual(["--cap-drop", "ALL"]);
  expect(args.slice(args.indexOf("--security-opt"), args.indexOf("--security-opt") + 2)).toEqual([
    "--security-opt", "no-new-privileges"
  ]);
  expect(args).toContain("--read-only");
}

afterEach(() => vi.unstubAllGlobals());

describe("sandbox image harness workspace compatibility", () => {
  it("keeps the non-root image default and documents the private bind-mount exception", () => {
    expect(sandboxImage).toMatch(/^USER node$/mu);
    expect(dockerPage).toContain("### Harness sandbox workspace identity");
    expect(dockerPage).toContain("macOS/Colima or Docker Desktop");
    expect(dockerPage).toContain("Linux when the harness runs as root");
    expect(dockerPage).toContain("0700");
    expect(dockerPage).toContain("container.user");
    expect(dockerPage).toContain("permission denied");
    expect(dockerPage).toContain("The provider does not detect this mismatch or choose the override automatically.");
    expect(rootMappedConfig()).toEqual({ sandbox: "container", container: { image, user: "0:0" } });
  });

  it.each([
    { name: "Linux root", platform: "linux", uid: 0, gid: 0 },
    { name: "macOS shared mounts", platform: "darwin", uid: 501, gid: 20 }
  ])("preserves the image user on $name; the documented override changes only the user argv", ({ platform, uid, gid }) => {
    // Constructor-only platform seam: no Docker or filesystem calls, and never mutate the real process identity.
    vi.stubGlobal("process", { ...hostProcess, platform, getuid: () => uid, geteuid: () => uid, getgid: () => gid });
    const original = runArgs(createContainerSandboxProvider({ image }).isolationPolicy);
    expect(original).not.toContain("--user");
    const config = rootMappedConfig();
    const explicit = runArgs(createContainerSandboxProvider(config.container).isolationPolicy);
    const at = explicit.indexOf("--user");
    expect(at).toBeGreaterThan(-1);
    expect(explicit.slice(at, at + 2)).toEqual(["--user", "0:0"]);
    expect([...explicit.slice(0, at), ...explicit.slice(at + 2)]).toEqual(original);
    assertMountAndIsolation(original);
    assertMountAndIsolation(explicit);
  });

  it("keeps native non-root Linux owner identity without requiring the root override", () => {
    vi.stubGlobal("process", { ...hostProcess, platform: "linux", getuid: () => 12345, geteuid: () => 12345, getgid: () => 23456 });
    const args = runArgs(createContainerSandboxProvider({ image }).isolationPolicy);
    expect(args.slice(args.indexOf("--user"), args.indexOf("--user") + 2)).toEqual(["--user", "12345:23456"]);
    assertMountAndIsolation(args);
    const configured = runArgs(createContainerSandboxProvider({ image, user: "6789:7890" }).isolationPolicy);
    expect(configured.slice(configured.indexOf("--user"), configured.indexOf("--user") + 2)).toEqual(["--user", "6789:7890"]);
    assertMountAndIsolation(configured);
  });
});

// Explicit opt-in, with no build/pull and no availability skip once requested. This is live
// regression coverage, NOT evidence until the orchestrator runs it on BOTH named backends.
const liveCase = process.env["OMEGA_SANDBOX_WORKSPACE_CASE"];
const liveImage = process.env["OMEGA_SANDBOX_WORKSPACE_IMAGE"];
const liveParent = process.env["OMEGA_SANDBOX_WORKSPACE_PARENT"];
describe.skipIf(!liveCase)("sandbox image root-mapped mounted workspace (live)", () => {
  it("diagnoses the image-only failure and reads/writes the private mount with the documented override", async () => {
    expect(["linux-root", "macos-root-mapped"]).toContain(liveCase);
    expect(process.platform).toBe(liveCase === "linux-root" ? "linux" : "darwin");
    if (liveCase === "linux-root") expect(process.geteuid?.()).toBe(0);
    expect(liveImage, "set the locally built candidate sandbox image tag").toBeTruthy();
    expect(liveParent, "set a disposable parent shared with the runtime VM, outside HOME/.omega").toBeTruthy();
    const inspect = JSON.parse(execFileSync("docker", ["image", "inspect", liveImage!], { encoding: "utf8", timeout: 15_000 }));
    expect(inspect[0].Config.User).toBe("node");
    const imageId: string = inspect[0].Id;
    expect(imageId).toMatch(/^sha256:[a-f0-9]{64}$/u);
    const parent = realpathSync(liveParent!);
    const baseDir = realpathSync(mkdtempSync(path.join(parent, "sandbox-image-workspace-")));
    try {
      for (const user of [undefined, rootMappedConfig().container.user]) {
        const provider = createContainerSandboxProvider({ baseDir, image: imageId, ...(user ? { user } : {}) });
        const workspace = await provider.createWorkspace({ files: { "seed.txt": "seed\n" } });
        try {
          expect(statSync(workspace.rootDir).mode & 0o777).toBe(0o700);
          // Prove this is the reviewed ownership mapping, not an unmounted /workspace or
          // a permissive VM share. A different mapping is a failed prerequisite, not a pass.
          const ownership = execFileSync("docker", [
            "run", "--rm", "--pull", "never", "--network", "none", "--read-only",
            "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "0:0",
            "-v", `${workspace.rootDir}:/workspace`, "-w", "/", imageId,
            "stat", "-c", "%u:%g:%a", "/workspace"
          ], { encoding: "utf8", timeout: 20_000 }).trim();
          expect(ownership).toBe("0:0:700");
          const command = {
            command: "sh",
            args: ["-eu", "-c", [
              'test "$(cat seed.txt)" = seed',
              'printf mounted-ok > result.txt',
              'id -u',
              'grep -E "^(CapEff|NoNewPrivs):" /proc/self/status'
            ].join("; ")],
            timeoutMs: 20_000
          };
          if (user === undefined) {
            expect(provider.isolationPolicy.user).toBeUndefined();
            // Runtimes either fail the initial chdir or run the shell, which then fails to read.
            const outcome = await provider.exec(workspace, command).then(
              (result) => ({ exitCode: result.exitCode, detail: result.stderr }),
              (error: unknown) => {
                expect(error).toBeInstanceOf(ContainerSandboxError);
                const failure = error as ContainerSandboxError;
                expect(failure.code).toBe("container_start_failed");
                return { exitCode: -1, detail: `${failure.message}\n${failure.detail ?? ""}` };
              }
            );
            expect(outcome.exitCode).not.toBe(0);
            expect(outcome.detail).toMatch(/permission denied|EACCES/iu);
          } else {
            const result = await provider.exec(workspace, command);
            expect(result.exitCode).toBe(0);
            expect(result.stdout).toMatch(/^0\r?$/mu);
            expect(result.stdout).toMatch(/^CapEff:\s+0+\r?$/mu);
            expect(result.stdout).toMatch(/^NoNewPrivs:\s+1\r?$/mu);
            expect(readFileSync(path.join(workspace.rootDir, "result.txt"), "utf8")).toBe("mounted-ok");
            expect(result.ociLifecycle).toMatchObject({ observationStatus: "observed", removalConfirmed: true });
          }
        } finally {
          await provider.destroyWorkspace(workspace);
        }
      }
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  }, 180_000);
});
