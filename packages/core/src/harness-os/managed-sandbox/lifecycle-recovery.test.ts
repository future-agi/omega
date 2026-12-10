/**
 * Managed-sandbox recovery fences against the REAL local provider and a REAL on-disk registry. A
 * "restart" rebuilds the runtime from the same rootDir; faults are injected only at the provider
 * boundary (a proxy around the real provider), never inside the lifecycle under test.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createArtifactFs, type ArtifactFS } from "../../harness-os-artifact-fs.js";
import { createLocalSandboxProvider, type SandboxProvider } from "../../harness-os-sandbox.js";
import { createManagedSandbox } from "./lifecycle.js";
import type { SandboxWorkspace } from "../sandbox/types.js";
import type { ManagedSandbox } from "./types.js";

let baseDir: string;
let artifactRoot: string;
let stateRoot: string;
let artifacts: ArtifactFS;

beforeEach(() => {
  baseDir = mkdtempSync(path.join(os.tmpdir(), "omega-lc-base-"));
  artifactRoot = mkdtempSync(path.join(os.tmpdir(), "omega-lc-art-"));
  stateRoot = mkdtempSync(path.join(os.tmpdir(), "omega-lc-state-"));
  artifacts = createArtifactFs({ root: artifactRoot });
});
afterEach(() => {
  for (const dir of [baseDir, artifactRoot, stateRoot]) rmSync(dir, { recursive: true, force: true });
});

const local = (): SandboxProvider => createLocalSandboxProvider({ baseDir });
const runtime = (provider: SandboxProvider = local(), extra: Record<string, unknown> = {}): ManagedSandbox =>
  createManagedSandbox({ provider, artifacts, rootDir: stateRoot, ...extra });

/** A provider that reports another kind, or hides a capability, or rewrites what adoption returns. */
function wrap(base: SandboxProvider, overrides: Record<string, unknown>): SandboxProvider {
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && prop in overrides) return overrides[prop];
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    }
  }) as SandboxProvider;
}

/** An active sandbox left behind by a "crashed" process, so the next runtime sees it fenced. */
async function crashedActive(id: string): Promise<void> {
  await runtime().allocate({ id, spec: { files: { "keep.txt": "kept" } } });
}

describe("createManagedSandbox options", () => {
  it("refuses a blank rootDir and a tenant that disagrees with the state store's", () => {
    expect(() => runtime(local(), { rootDir: "   " })).toThrow(/rootDir, when provided, must be a non-empty path/);
    expect(() => runtime(local(), { tenantId: "tenant-a", stateStore: { tenantId: "tenant-b", registry: {}, meter: {} } })).toThrow(
      /does not match state-store tenant/
    );
  });

  it("refuses every operation once closed", async () => {
    const managed = runtime();
    await managed.allocate({ id: "closing" });
    await managed.close?.();
    await expect(managed.allocate({ id: "after-close" })).rejects.toMatchObject({ code: "runtime_closed" });
    await expect(managed.recover("closing", { approvedBaseDir: baseDir })).rejects.toMatchObject({ code: "runtime_closed" });
  });
});

describe("recover", () => {
  it("requires an approved base directory", async () => {
    await crashedActive("needs-base");
    await expect(runtime().recover("needs-base", {} as never)).rejects.toMatchObject({ code: "invalid_options" });
  });

  it("returns an already-active sandbox unchanged and refuses one that is not awaiting recovery", async () => {
    const managed = runtime();
    const active = await managed.allocate({ id: "live" });
    expect(await managed.recover("live", { approvedBaseDir: baseDir })).toEqual(active);
    await managed.destroy("live", { approvedBaseDir: baseDir });
    await expect(managed.recover("live", { approvedBaseDir: baseDir })).rejects.toMatchObject({ code: "recovery_required" });
    await expect(managed.recover("never-existed", { approvedBaseDir: baseDir })).rejects.toBeDefined();
  });

  it("refuses to recover a binding owned by a different provider kind, leaving the record fenced", async () => {
    await crashedActive("other-kind");
    const stranger = runtime(wrap(local(), { kind: "elsewhere" }));
    expect(stranger.get("other-kind")).toMatchObject({ state: "recovery_required" });
    await expect(stranger.recover("other-kind", { approvedBaseDir: baseDir })).rejects.toMatchObject({ code: "recovery_failed" });
    expect(stranger.get("other-kind")).toMatchObject({ state: "recovery_required" });
    expect(stranger.get("other-kind")?.pendingCleanup).toBeDefined();
  });

  it("refuses when the provider cannot adopt a workspace fail-closed", async () => {
    await crashedActive("no-adopt");
    const managed = runtime(wrap(local(), { supportsWorkspaceAdoption: false, supportsWorkspaceAdoptionEpoch: false }));
    await expect(managed.recover("no-adopt", { approvedBaseDir: baseDir })).rejects.toMatchObject({ code: "recovery_unsupported" });
  });

  type Adopt = (workspace: SandboxWorkspace, options: unknown) => Promise<SandboxWorkspace>;
  const realAdopt = (): Adopt => {
    const real = local() as unknown as { adoptWorkspace: Adopt };
    return (workspace, options) => real.adoptWorkspace(workspace, options);
  };

  it("wraps a provider's refusal as recovery_failed with the cause, and does not activate the sandbox", async () => {
    await crashedActive("refused");
    const managed = runtime(
      wrap(local(), {
        adoptWorkspace: async () => {
          throw new Error("ownership proof rejected");
        }
      })
    );
    const error = await managed.recover("refused", { approvedBaseDir: baseDir }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "recovery_failed" });
    expect((error as Error).message).toMatch(/refused recovery for sandbox 'refused': ownership proof rejected/);
    expect(managed.get("refused")?.state).toBe("recovery_required");
  });

  it("rejects an adopted workspace that is not the one on record, or that changes the one-phase token", async () => {
    await crashedActive("mismatch");
    const adopt = realAdopt();
    const otherId = runtime(wrap(local(), { adoptWorkspace: async (w: SandboxWorkspace, o: unknown) => ({ ...(await adopt(w, o)), id: "some-other-workspace" }) }));
    await expect(otherId.recover("mismatch", { approvedBaseDir: baseDir })).rejects.toMatchObject({ code: "provider_invalid" });
    const newToken = runtime(wrap(local(), { adoptWorkspace: async (w: SandboxWorkspace, o: unknown) => ({ ...(await adopt(w, o)), recoveryToken: "0".repeat(64) }) }));
    await expect(newToken.recover("mismatch", { approvedBaseDir: baseDir })).rejects.toMatchObject({ code: "provider_invalid" });
    expect(newToken.get("mismatch")?.state).toBe("recovery_required");
  });

  it("recovers with a one-phase provider that returns the same binding", async () => {
    await crashedActive("one-phase");
    const recovered = await runtime(wrap(local(), { adoptWorkspace: realAdopt() })).recover("one-phase", { approvedBaseDir: baseDir });
    expect(recovered).toMatchObject({ state: "active", generation: 1 });
    expect(recovered.pendingCleanup).toBeUndefined();
  });

  describe("two-phase adoption (prepare, persist, commit)", () => {
    const FRESH = "ab".repeat(32);
    const twoPhase = (overrides: Record<string, unknown> = {}): SandboxProvider =>
      wrap(local(), {
        supportsWorkspaceAdoptionEpoch: true,
        prepareWorkspaceAdoption: async (w: SandboxWorkspace, o: unknown) => ({ ...(await realAdopt()(w, o)), recoveryToken: FRESH }),
        commitWorkspaceAdoption: async () => undefined,
        ...overrides
      });

    it("persists the prepared epoch before committing it", async () => {
      await crashedActive("two-phase");
      const order: string[] = [];
      const managed = runtime(
        twoPhase({
          commitWorkspaceAdoption: async () => {
            order.push(`commit-sees-state:${managedRef?.get("two-phase")?.state}`);
          }
        })
      );
      const managedRef: ManagedSandbox | undefined = managed;
      const recovered = await managed.recover("two-phase", { approvedBaseDir: baseDir });
      expect(order).toEqual(["commit-sees-state:active"]);
      expect(recovered.workspace?.recoveryToken).toBe(FRESH);
    });

    it("re-fences the sandbox, keeping the prepared handle for retry, when the commit is lost", async () => {
      await crashedActive("commit-fails");
      const managed = runtime(twoPhase({ commitWorkspaceAdoption: async () => { throw new Error("epoch commit lost"); } }));
      const error = await managed.recover("commit-fails", { approvedBaseDir: baseDir }).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ code: "recovery_failed" });
      expect((error as Error).message).toMatch(/could not commit recovery/);
      expect(managed.get("commit-fails")).toMatchObject({
        state: "recovery_required",
        cleanupError: expect.stringMatching(/could not be committed/),
        pendingCleanup: { recoveryToken: FRESH }
      });
      expect(managed.get("commit-fails")?.workspace).toBeUndefined();
    });

    it("rejects a prepared epoch that did not mint a fresh token", async () => {
      await crashedActive("stale-epoch");
      const stale = twoPhase({ prepareWorkspaceAdoption: async (w: SandboxWorkspace) => ({ ...w }) });
      await expect(runtime(stale).recover("stale-epoch", { approvedBaseDir: baseDir })).rejects.toMatchObject({ code: "provider_invalid" });
    });
  });
});
