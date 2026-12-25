/**
 * The end of a workspace proves that no container is left on it. A workspace that surely never had one needs no list; every
 * other one is listed. Each case below plants a container that the end of the workspace has to find and remove. Real
 * workspaces, real admission and removal paths; only the container CLI is simulated.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { POOL_SCOPE_PREFIX } from "./pooled-workspace-claim.js";
import { createPooledContainerSandboxProvider } from "./provider.js";
import { buildRunArgs } from "./run-args.js";
import type { SandboxWorkspace } from "./types.js";
import {
  type AllocationFixture,
  cleanFixture,
  fixture,
  options,
  provider,
} from "./workspace-allocation.fixture.js";

const CONTAINER = "c".repeat(64);
const POOL = `${POOL_SCOPE_PREFIX}container-starts`;

describe.skipIf(process.platform === "win32")("the containers at the end of a workspace", () => {
  let f: AllocationFixture;
  beforeEach(() => {
    f = fixture();
    const standing = path.join(f.scratch, "standing");
    // `run` answers with an error although the container was made, as when the CLI or the daemon breaks off.
    writeFileSync(
      f.runtime,
      `#!/bin/sh
printf '%s\\n' "$*" >> '${f.calls}'
case "$1" in
  ps) if [ -f '${standing}' ]; then cat '${standing}'; fi; exit 0 ;;
  inspect) if [ -f '${standing}' ]; then cat '${standing}.json'; exit 0; fi; echo "Error: No such container: $4" >&2; exit 1 ;;
  rm) rm '${standing}'; exit 0 ;;
  run) echo ${CONTAINER} > '${standing}'; echo "docker: Error response from daemon: broken off" >&2; exit 125 ;;
  *) exit 42 ;;
esac
`,
      { mode: 0o700 },
    );
  });
  afterEach(() => cleanFixture(f));

  const calls = (): string[] =>
    existsSync(f.calls) ? readFileSync(f.calls, "utf8").trim().split("\n") : [];
  const lists = (): string[] => calls().filter((call) => call.startsWith("ps "));
  const standing = (): boolean => existsSync(path.join(f.scratch, "standing"));
  /** What the container CLI answers about a container with the labels and the mount of this workspace. */
  const describeContainerOf = (workspace: SandboxWorkspace): void =>
    writeFileSync(
      path.join(f.scratch, "standing.json"),
      JSON.stringify([
        {
          Id: CONTAINER,
          Config: {
            Labels: {
              "omega.sandbox": "1",
              "omega.sandbox.workspace": workspace.id,
              "omega.sandbox.provider": workspace.providerId,
              "omega.sandbox.ownership": workspace.recoveryToken,
            },
          },
          Mounts: [
            {
              Type: "bind",
              Source: workspace.rootDir,
              Destination: "/workspace",
              RW: true,
            },
          ],
        },
      ]),
    );
  const plant = (workspace: SandboxWorkspace): void => {
    describeContainerOf(workspace);
    writeFileSync(path.join(f.scratch, "standing"), `${CONTAINER}\n`);
  };
  const removedWithItsContainer = (workspace: SandboxWorkspace): void => {
    expect(lists()[0]).toContain(`label=omega.sandbox.ownership=${workspace.recoveryToken}`);
    expect(standing()).toBe(false);
    expect(existsSync(workspace.rootDir)).toBe(false);
  };

  it("are not listed when nobody ran anything in it, and its folder is gone all the same", async () => {
    const own = provider(f);
    const workspace = await own.createWorkspace({
      files: { "note.txt": "kept until the end" },
    });
    await own.withHostWorkspaceOperation(workspace, async () => undefined);
    await own.destroyWorkspace(workspace);
    expect(lists()).toEqual([]);
    expect(existsSync(workspace.rootDir)).toBe(false);
  });

  it("are found after a command whose start broke off with an error although the container was made", async () => {
    const own = provider(f);
    const workspace = await own.createWorkspace();
    describeContainerOf(workspace);
    await expect(own.exec(workspace, { command: "true" })).rejects.toThrow();
    plant(workspace);
    writeFileSync(f.calls, "");
    await own.destroyWorkspace(workspace);
    removedWithItsContainer(workspace);
  });

  it("are found when a service was started", async () => {
    const own = provider(f);
    const workspace = await own.createWorkspace();
    describeContainerOf(workspace);
    await expect(
      own.startService(workspace, {
        id: "web",
        command: "true",
        ports: [{ containerPort: 8080 }],
      }),
    ).rejects.toThrow();
    plant(workspace);
    writeFileSync(f.calls, "");
    await own.destroyWorkspace(workspace);
    removedWithItsContainer(workspace);
  });

  it("are found when somebody else built the command line with the exported builder", async () => {
    const own = provider(f);
    const workspace = await own.createWorkspace();
    const args = buildRunArgs(own.isolationPolicy, {
      containerName: "somebody-else",
      workspaceId: workspace.id,
      providerId: workspace.providerId,
      ownershipNonce: workspace.recoveryToken!,
      launchNonce: "launch",
      workspaceHostRoot: workspace.rootDir,
      containerWorkdir: "/workspace",
      network: "none",
      envArgs: [],
      command: "true",
      commandArgs: [],
    });
    expect(args).toContain(`omega.sandbox.ownership=${workspace.recoveryToken}`);
    plant(workspace);
    await own.destroyWorkspace(workspace);
    removedWithItsContainer(workspace);
  });

  it("are found by a provider that did not make the workspace: cleanup after a restart, and adoption", async () => {
    const cleaned = await provider(f).createAllocatedWorkspace(f.request);
    plant(cleaned);
    await provider(f).recoverWorkspaceCleanup(cleaned, options(f));
    removedWithItsContainer(cleaned);

    writeFileSync(f.calls, "");
    const second = await provider(f).createAllocatedWorkspace({
      ...f.request,
      allocationKey: "second",
    });
    plant(second);
    const heir = provider(f);
    const adopted = await heir.adoptWorkspace(second, options(f));
    expect(standing()).toBe(false);
    plant(adopted);
    writeFileSync(f.calls, "");
    await heir.destroyWorkspace(adopted);
    removedWithItsContainer(adopted);
  });

  it("are not taken for removed by the provider that gave its workspace away", async () => {
    const first = provider(f);
    const workspace = await first.createAllocatedWorkspace(f.request);
    const heir = provider(f);
    const adopted = await heir.adoptWorkspace(workspace, options(f));
    plant(adopted);
    await expect(first.destroyWorkspace(workspace)).rejects.toThrow();
    expect(standing()).toBe(true);
    expect(existsSync(adopted.rootDir)).toBe(true);
    writeFileSync(f.calls, "");
    await heir.destroyWorkspace(adopted);
    removedWithItsContainer(adopted);
  });

  it("are listed for every workspace of a pool, which another process can claim", async () => {
    const pooled = createPooledContainerSandboxProvider(
      {
        baseDir: f.baseDir,
        binaryPath: f.runtime,
        workspaceDeletion: { mode: "portable" },
      },
      { pooledWorkspaceScope: POOL },
    );
    const workspace = await pooled.createAllocatedWorkspace({
      ...f.request,
      ownershipScope: POOL,
    });
    plant(workspace);
    await pooled.destroyWorkspace(workspace);
    removedWithItsContainer(workspace);
  });
});
