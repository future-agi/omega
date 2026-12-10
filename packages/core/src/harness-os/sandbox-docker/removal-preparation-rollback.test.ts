import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ownField } from "../../own-fields.js";
import { fixture, observedProvider, options, request, preparationCount, snapshot, cleanFixture, attempt, success, typedRefusal, type PreparationFixture } from "./removal-preparation.fixture.js";

const fixtures: PreparationFixture[] = [];
function fresh(): PreparationFixture { const f = fixture(); fixtures.push(f); return f; }
afterEach(() => { for (const f of fixtures.splice(0)) cleanFixture(f); });
function reservationRoot(f: PreparationFixture, key: string): string {
  const digest = createHash("sha256").update("container").update("\0").update(key).digest("hex");
  const value: unknown = JSON.parse(readFileSync(path.join(f.baseDir, ".omega-container-workspace-ownership", "allocations", digest.slice(0, 2), `${digest}.1`), "utf8"));
  const name = ownField(ownField(value, "identity"), "rootName");
  if (typeof name !== "string") throw new Error("Expected the real allocation's reserved root name.");
  return path.join(f.baseDir, name);
}

describe.skipIf(process.platform === "win32")("preparation rollback respects repair-one ledger phases", () => {
  for (const entry of ["legacy", "allocated"] as const) {
    it(`${entry}: an initially non-private ownership directory refuses before reservation, root or preparation`, async () => {
      const f = fresh(), control = path.join(f.baseDir, ".omega-container-workspace-ownership");
      mkdirSync(control, { mode: 0o755 }); chmodSync(control, 0o755);
      const p = observedProvider(f, async () => { throw new Error("preparation must not run before ownership"); });
      const before = snapshot(f.baseDir);
      expect(await typedRefusal(() => entry === "legacy" ? p.provider.createWorkspace() : p.provider.createAllocatedWorkspace(request(f))), "invalid ownership-directory persistence refuses creation").toBe(true);
      expect(snapshot(f.baseDir) === before && preparationCount(f) === 0, "failure creates no unaddressable root and calls no preparation").toBe(true);
      chmodSync(control, 0o700);
      const created = await success(() => entry === "legacy" ? p.provider.createWorkspace() : p.provider.createAllocatedWorkspace(request(f)));
      expect(existsSync(created.rootDir), "failure before reservation is retryable after restoring control-directory mode").toBe(true);
    });

    it(`${entry}: ownership-marker publication failure leaves only ledger-addressable empty-root debt, never preparation`, async () => {
      const f = fresh(); let collision = "", inject = true;
      const p = observedProvider(f, async () => { throw new Error("pre-marker preparation is forbidden"); }, {
        workspaceAllocationCheckpoint: async (cut) => {
          if (cut !== "after-created" || !inject) return;
          const rows = await deadline(p.provider.listWorkspaceAllocations(options(f)));
          if (rows.length !== 1) throw new Error("Expected one genuine created allocation.");
          // Occupy the exact marker path with a directory. link(temp, marker) must fail, not replace it.
          // This is adversarial filesystem data, not a fabricated ownership marker or a private registry injection.
          const markerKey = createHash("sha256").update(rows[0]!.workspaceId).digest("hex");
          collision = path.join(f.baseDir, ".omega-container-workspace-ownership", `${markerKey}.json`);
          mkdirSync(collision, { mode: 0o700 });
        }
      });
      const result = await attempt(() => entry === "legacy" ? p.provider.createWorkspace() : p.provider.createAllocatedWorkspace(request(f)));
      expect(!result.ok && hasCode(result.error), "real exclusive marker publication failed").toBe(true);
      expect(collision !== "" && existsSync(collision) && preparationCount(f) === 0, "pre-marker failure never invokes even a throwing preparation").toBe(true);
      // Remove only the deliberately planted collision; Core retained it instead of overwriting an unknown object.
      rmdirSync(collision); inject = false;
      const rows = await success(() => p.provider.listWorkspaceAllocations(options(f)));
      expect(rows.length === 1 && rows[0]?.phase === "created", "pre-marker debt is listed by its durable allocation identity").toBe(true);
      const key = rows[0]!.allocationKey, root = reservationRoot(f, key);
      expect(existsSync(root) && readdirSync(root).length === 0, "no tenant bytes existed before marker persistence").toBe(true);
      // Exercise the empty-only restriction before the successful reconcile row. No recursive rollback/preparation.
      const planted = path.join(root, "foreign"); writeFileSync(planted, "fixture", { mode: 0o600 });
      const before = snapshot(f.baseDir);
      expect(await typedRefusal(() => p.provider.reconcileWorkspaceAllocation({ ...request(f), allocationKey: key }), ["unsafe_destroy"]), "unregistered non-empty root refuses reconciliation").toBe(true);
      expect(snapshot(f.baseDir) === before && preparationCount(f) === 0, "empty-only refusal changes nothing and never prepares").toBe(true);
      unlinkSync(planted);
      expect((await success(() => p.provider.reconcileWorkspaceAllocation({ ...request(f), allocationKey: key }))).state === "absent", "ledger-owner reconciliation removes only the empty original root").toBe(true);
      expect(!existsSync(root) && preparationCount(f) === 0, "no unaddressable root or pre-registration preparation remains").toBe(true);
      const terminal = await success(() => p.provider.listWorkspaceAllocations(options(f)));
      expect(terminal.length === 1 && terminal[0]?.phase === "settled", "both key origins retain permanent terminal nonreuse").toBe(true);
      expect(await typedRefusal(() => p.provider.createAllocatedWorkspace({ ...request(f), allocationKey: key })), "the settled key cannot be reused").toBe(true);
    });
  }

  it("registered seed rollback can prepare and fail, then reconcile exposes the canonical retry handle", async () => {
    const f = fresh(); let fail = true;
    const p = observedProvider(f, async () => { if (fail) throw new Error("temporary rollback preparation failure"); });
    const result = await attempt(() => p.provider.createAllocatedWorkspace(request(f), { files: { "../invalid": "fixture" } }));
    expect(!result.ok && p.seen.length === 1 && p.seen[0]?.reason === "creation-rollback", "only post-registration rollback invokes preparation").toBe(true);
    const outcome = await success(() => p.provider.reconcileWorkspaceAllocation(request(f)));
    expect(outcome.state === "allocated" && outcome.phase === "registered", "failed registered rollback remains addressable").toBe(true);
    if (outcome.state !== "allocated") throw new Error("Expected registered rollback debt.");
    fail = false; await success(() => p.provider.recoverWorkspaceCleanup(outcome.workspace, options(f)));
    expect(p.seen.length === 2 && !existsSync(outcome.workspace.rootDir), "the canonical registered rollback handle remains cleanup-retryable").toBe(true);
  });
});

import { deadline, hasCode } from "./removal-preparation.fixture.js";
