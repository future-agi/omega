import { existsSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { SandboxWorkspace } from "./types.js";
import { fixture, observedProvider, options, request, markerPath, preparationCount, snapshot, cleanFixture,
  deadline, barrier, attempt, success, hasCode, type Attempt, type PreparationFixture } from "./removal-preparation.fixture.js";

const fixtures: PreparationFixture[] = [];
function fresh(): PreparationFixture { const f = fixture(); fixtures.push(f); return f; }
afterEach(() => { for (const f of fixtures.splice(0)) cleanFixture(f); });

describe.skipIf(process.platform === "win32")("preparation contexts are active lifetimes, not workspace membership", () => {
  for (const entry of ["destroy", "recover"] as const) {
    for (const providers of ["same", "different"] as const) {
      it(`${entry}: two active preparations cross-remove on ${providers} providers and promptly refuse rather than deadlock`, async () => {
        const f = fresh(), bothActive = barrier();
        let entered = 0;
        const nested: boolean[] = [];
        let a!: SandboxWorkspace, b!: SandboxWorkspace;
        const callback = async (id: string): Promise<void> => {
          entered += 1; if (entered === 2) bothActive.release();
          await deadline(bothActive.wait, 5_000);
          const destination = id === a.id ? right.provider : left.provider, workspace = id === a.id ? b : a;
          const result = await attempt(() => entry === "destroy" ? destination.destroyWorkspace(workspace) : destination.recoverWorkspaceCleanup(workspace, options(f)), 2_000);
          nested.push(!result.ok && hasCode(result.error, ["unsafe_destroy"]));
        };
        const left = observedProvider(f, async (target) => callback(target.workspaceId));
        const right = providers === "same" ? left : observedProvider(f, async (target) => callback(target.workspaceId));
        a = await success(() => left.provider.createWorkspace()); b = await success(() => right.provider.createWorkspace());
        // Both outer calls are initiated OUTSIDE any preparation. Neither can be refused by the context guard.
        const outer = await attempt(() => Promise.all([left.provider.destroyWorkspace(a), right.provider.destroyWorkspace(b)]));
        bothActive.release();
        expect(outer.ok && entered === 2 && nested.length === 2 && nested.every(Boolean), "both nested cross-removals refuse within a deadline and the outers finish").toBe(true);
        expect(!existsSync(a.rootDir) && !existsSync(b.rootDir), "no mutually waiting destroy remains").toBe(true);
      }, 25_000);
    }

    it(`${entry}: immediate same-workspace reentry is typed and bounded`, async () => {
      const f = fresh(); let workspace!: SandboxWorkspace, refused = false;
      const p = observedProvider(f, async () => {
        const result = await attempt(() => entry === "destroy" ? p.provider.destroyWorkspace(workspace) : p.provider.recoverWorkspaceCleanup(workspace, options(f)), 2_000);
        refused = !result.ok && hasCode(result.error, ["unsafe_destroy"]);
      });
      workspace = await success(() => p.provider.createWorkspace());
      await success(() => p.provider.destroyWorkspace(workspace));
      expect(refused && p.seen.length === 1 && !existsSync(workspace.rootDir), "self-reentry refuses promptly and outer removal completes").toBe(true);
    });

    it(`${entry}: a preparation-created retry waits until failed outer removal settles, then succeeds`, async () => {
      const f = fresh(), releaseRetry = barrier();
      let workspace!: SandboxWorkspace, retry: Promise<Attempt<void>> | undefined, first = true;
      const p = observedProvider(f, async () => {
        if (!first) return;
        first = false;
        // This async resource inherits the preparation's ALS token, but must not inherit permanent refusal.
        retry = attempt(async () => {
          await deadline(releaseRetry.wait);
          if (entry === "destroy") await deadline(p.provider.destroyWorkspace(workspace));
          else await deadline(p.provider.recoverWorkspaceCleanup(workspace, options(f)));
        });
        throw new Error("transient helper failure");
      });
      workspace = await success(() => p.provider.createAllocatedWorkspace(request(f), { files: { "retained": "fixture" } }));
      const before = snapshot(workspace.rootDir), marker = readFileSync(markerPath(f, workspace));
      try {
        const outer = await attempt(() => p.provider.destroyWorkspace(workspace));
        expect(!outer.ok && p.seen.length === 1, "outer rejection has settled while the retry remains gated").toBe(true);
        expect(snapshot(workspace.rootDir) === before && readFileSync(markerPath(f, workspace)).equals(marker), "G6 retains the original root and marker").toBe(true);
        const rows = await success(() => p.provider.listWorkspaceAllocations(options(f)));
        expect(rows.length === 1 && rows[0]?.phase === "returned", "failed outer removal leaves live allocation debt").toBe(true);
      } finally { releaseRetry.release(); }
      expect(retry !== undefined, "the callback created the gated retry task").toBe(true);
      const retried = await deadline(retry!);
      expect(retried.ok && p.seen.length === 2 && !existsSync(workspace.rootDir), "expired activity allows the descendant retry to prepare and settle").toBe(true);
      expect((await success(() => p.provider.reconcileWorkspaceAllocation(request(f)))).state === "absent", "retry success is the only terminal transition").toBe(true);
    });
  }

  it("fresh recovery's own preparation promptly refuses nested recovery of its persisted handle", async () => {
    const f = fresh(), owner = observedProvider(f);
    const workspace = await success(() => owner.provider.createWorkspace());
    let refused = false, unchanged = false;
    const recovery = observedProvider(f, async () => {
      const before = snapshot(f.baseDir);
      const nested = await attempt(() => recovery.provider.recoverWorkspaceCleanup(workspace, options(f)), 2_000);
      refused = !nested.ok && hasCode(nested.error, ["unsafe_destroy"]);
      unchanged = snapshot(f.baseDir) === before;
    });
    await success(() => recovery.provider.recoverWorkspaceCleanup(workspace, options(f)));
    expect(refused && unchanged && recovery.seen.length === 1 && owner.seen.length === 0, "recovery-origin reentry refuses without another proof or effect").toBe(true);
    expect(!existsSync(workspace.rootDir), "outer recovery finishes after nested refusal").toBe(true);
  });

  it("any workspace-removing entry point refuses before starting work on an otherwise idle second allocation", async () => {
    const f = fresh(), other = observedProvider(f), second = await success(() => other.provider.createAllocatedWorkspace(request(f)));
    const results: boolean[] = [];
    const p = observedProvider(f, async () => {
      const before = snapshot(f.baseDir), count = preparationCount(f);
      const calls: Array<() => Promise<unknown>> = [
        () => other.provider.destroyWorkspace(second),
        () => other.provider.recoverWorkspaceCleanup(second, options(f)),
        () => other.provider.reconcileWorkspaceAllocation(request(f)), // This can perform empty-only removal.
        () => other.provider.createAllocatedWorkspace({ ...request(f), allocationKey: "nested-allocation" }), // May roll back.
        () => other.provider.createWorkspace(),
        () => other.provider.prepareWorkspaceAdoption(second, options(f)) // This removes runtime containers.
      ];
      for (const call of calls) {
        const result = await attempt(call, 2_000);
        results.push(!result.ok && hasCode(result.error, ["unsafe_destroy"]) && snapshot(f.baseDir) === before && preparationCount(f) === count);
      }
    });
    const first = await success(() => p.provider.createWorkspace());
    await success(() => p.provider.destroyWorkspace(first));
    expect(results.length === 6 && results.every(Boolean), "active preparation refuses every removal-capable entry point without another allocation effect").toBe(true);
    expect(other.seen.length === 0 && existsSync(second.rootDir), "idle second allocation was not joined, removed or prepared").toBe(true);
    await success(() => other.provider.destroyWorkspace(second));
  });

  it("external concurrent destroys still coalesce while preparation is active", async () => {
    const f = fresh(), entered = barrier(), release = barrier();
    const p = observedProvider(f, async () => { entered.release(); await deadline(release.wait); });
    const workspace = await success(() => p.provider.createWorkspace());
    const first = attempt(() => p.provider.destroyWorkspace(workspace));
    await deadline(entered.wait);
    const second = attempt(() => p.provider.destroyWorkspace(workspace));
    release.release();
    const results = await deadline(Promise.all([first, second]));
    expect(results.every((result) => result.ok) && p.seen.length === 1, "external callers join one removal instead of being treated as callback descendants").toBe(true);
  });
});
