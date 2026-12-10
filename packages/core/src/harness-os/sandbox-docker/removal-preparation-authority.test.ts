import { existsSync, mkdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fixture, observedProvider, options, markerPath, preparationCount, snapshot, cleanFixture, success, typedRefusal, type PreparationFixture } from "./removal-preparation.fixture.js";

const fixtures: PreparationFixture[] = [];
function fresh(): PreparationFixture { const f = fixture(); fixtures.push(f); return f; }
afterEach(() => { for (const f of fixtures.splice(0)) cleanFixture(f); });

async function unchangedRefusal(f: PreparationFixture, operation: () => Promise<unknown>): Promise<void> {
  const before = snapshot(f.baseDir);
  expect(preparationCount(f) === 0, "every instrumented provider starts the refusal with zero preparations").toBe(true);
  expect(await typedRefusal(operation), "the individual authority attempt refuses with a container error code").toBe(true);
  expect(snapshot(f.baseDir) === before, "the individual refusal changes no filesystem identity, mode or bytes").toBe(true);
  expect(preparationCount(f) === 0, "no provider prepared the refused handle").toBe(true);
}

describe.skipIf(process.platform === "win32")("preparation authority refusal matrix", () => {
  for (const entry of ["destroy", "recover"] as const) {
    it(`${entry}: a forged look-alike on the live owner cannot select its registry entry`, async () => {
      const f = fresh(), owner = observedProvider(f), workspace = await success(() => owner.provider.createWorkspace());
      const copied = { ...workspace };
      await unchangedRefusal(f, () => entry === "destroy" ? owner.provider.destroyWorkspace(copied) : owner.provider.recoverWorkspaceCleanup(copied, options(f)));
    });

    it.each(["token", "provider", "foreign-root"] as const)(`${entry}: wrong %s refuses before preparation`, async (field) => {
      const f = fresh(), owner = observedProvider(f), recovery = observedProvider(f);
      const workspace = await success(() => owner.provider.createWorkspace());
      const sibling = path.join(f.baseDir, "foreign-sibling"); mkdirSync(sibling, { mode: 0o700 });
      writeFileSync(path.join(sibling, "keep"), "foreign fixture");
      const forged = field === "token" ? { ...workspace, recoveryToken: workspace.recoveryToken === "0".repeat(64) ? "1".repeat(64) : "0".repeat(64) }
        : field === "provider" ? { ...workspace, providerId: "csbx-provider-forged" } : { ...workspace, rootDir: sibling };
      await unchangedRefusal(f, () => entry === "destroy" ? owner.provider.destroyWorkspace(forged) : recovery.provider.recoverWorkspaceCleanup(forged, options(f)));
    });

    it(`${entry}: missing durable marker refuses without changing the still-live root or allocation log`, async () => {
      const f = fresh(), owner = observedProvider(f), recovery = observedProvider(f);
      const workspace = await success(() => owner.provider.createWorkspace({ files: { "keep": "fixture" } }));
      unlinkSync(markerPath(f, workspace));
      await unchangedRefusal(f, () => entry === "destroy" ? owner.provider.destroyWorkspace(workspace) : recovery.provider.recoverWorkspaceCleanup(workspace, options(f)));
    });

    it(`${entry}: replaced root inode refuses without changing either the replacement or original`, async () => {
      const f = fresh(), owner = observedProvider(f), recovery = observedProvider(f);
      const workspace = await success(() => owner.provider.createWorkspace({ files: { "original": "fixture" } }));
      renameSync(workspace.rootDir, `${workspace.rootDir}-original`); mkdirSync(workspace.rootDir, { mode: 0o700 });
      writeFileSync(path.join(workspace.rootDir, "replacement"), "foreign fixture");
      await unchangedRefusal(f, () => entry === "destroy" ? owner.provider.destroyWorkspace(workspace) : recovery.provider.recoverWorkspaceCleanup(workspace, options(f)));
    });

    it(`${entry}: committed adoption makes the original epoch stale before any preparation`, async () => {
      const f = fresh(), owner = observedProvider(f), adopter = observedProvider(f), next = observedProvider(f), recovery = observedProvider(f);
      const workspace = await success(() => owner.provider.createWorkspace());
      const adopted = await success(() => adopter.provider.adoptWorkspace(workspace, options(f)));
      // The immediate source is intentionally retained for interrupted handoff cleanup. A second handoff retires
      // that original epoch from the marker; this tests a truly stale epoch without removing repair-one compatibility.
      const current = await success(() => next.provider.adoptWorkspace(adopted, options(f)));
      expect(current.providerId !== workspace.providerId && preparationCount(f) === 0, "adoption changed the genuine epoch without preparing removal").toBe(true);
      await unchangedRefusal(f, () => entry === "destroy" ? owner.provider.destroyWorkspace(workspace) : recovery.provider.recoverWorkspaceCleanup(workspace, options(f)));
      await success(() => next.provider.destroyWorkspace(current));
      expect(next.seen.length === 1, "the positive control accepts only the current canonical epoch").toBe(true);
    });

    it(`${entry}: an exact disposed handle is the specified no-op, not another preparation`, async () => {
      const f = fresh(), owner = observedProvider(f), workspace = await success(() => owner.provider.createWorkspace());
      await success(() => owner.provider.destroyWorkspace(workspace));
      expect(owner.seen.length === 1, "initial disposal prepared exactly once").toBe(true);
      owner.seen.splice(0); const before = snapshot(f.baseDir);
      await success(() => entry === "destroy" ? owner.provider.destroyWorkspace(workspace) : owner.provider.recoverWorkspaceCleanup(workspace, options(f)));
      expect(snapshot(f.baseDir) === before && preparationCount(f) === 0, "disposed no-op preserves all bytes and performs zero preparations").toBe(true);
    });
  }

  it("destroy on the wrong provider cannot use an otherwise genuine live handle", async () => {
    const f = fresh(), owner = observedProvider(f), other = observedProvider(f);
    const workspace = await success(() => owner.provider.createWorkspace());
    await unchangedRefusal(f, () => other.provider.destroyWorkspace(workspace));
  });

  it("recovery wrong ownership scope and approved base each refuse independently", async () => {
    const f = fresh(), owner = observedProvider(f), recovery = observedProvider(f);
    const workspace = await success(() => owner.provider.createWorkspace());
    await unchangedRefusal(f, () => recovery.provider.recoverWorkspaceCleanup(workspace, { ...options(f), ownershipScope: "wrong-scope" }));
    await unchangedRefusal(f, () => recovery.provider.recoverWorkspaceCleanup(workspace, { ...options(f), approvedBaseDir: f.scratch }));
    // destroyWorkspace has no scope/base arguments: its provider registration supplies both, covered by wrong-provider.
  });

  it("a genuine foreign-scope handle cannot be destroyed by another provider or recovered under its default scope", async () => {
    const f = fresh(), owner = observedProvider(f), foreign = observedProvider(f);
    const workspace = await success(() => foreign.provider.createWorkspace({ ownershipScope: "foreign-scope" }));
    await unchangedRefusal(f, () => owner.provider.destroyWorkspace(workspace));
    await unchangedRefusal(f, () => owner.provider.recoverWorkspaceCleanup(workspace, options(f)));
  });

  it("a provider bound to another approved base cannot destroy or recover the foreign handle", async () => {
    const f = fresh(), owner = observedProvider(f), foreignBase = path.join(f.scratch, "other-private-base");
    mkdirSync(foreignBase, { mode: 0o700 });
    const foreign = observedProvider(f, undefined, { baseDir: foreignBase });
    const workspace = await success(() => owner.provider.createWorkspace());
    const outside = snapshot(foreignBase);
    await unchangedRefusal(f, () => foreign.provider.destroyWorkspace(workspace));
    expect(snapshot(foreignBase) === outside, "wrong-provider destroy preserves its unrelated base").toBe(true);
    await unchangedRefusal(f, () => foreign.provider.recoverWorkspaceCleanup(workspace, { ownershipScope: "container", approvedBaseDir: foreignBase }));
    expect(snapshot(foreignBase) === outside, "wrong-base recovery preserves its unrelated base").toBe(true);
  });

  it("fresh recovery accepts a genuine serialized handle; object identity is only a live-registry constraint", async () => {
    const f = fresh(), owner = observedProvider(f), recovery = observedProvider(f);
    const workspace = await success(() => owner.provider.createWorkspace());
    await success(() => recovery.provider.recoverWorkspaceCleanup({ ...workspace }, options(f)));
    expect(owner.seen.length === 0 && recovery.seen.length === 1 && !existsSync(workspace.rootDir), "durable restart authority still works without a live object identity").toBe(true);
  });

  it("a swapped final symlink is refused through both public removal APIs", async () => {
    const f = fresh(), owner = observedProvider(f), recovery = observedProvider(f);
    const workspace = await success(() => owner.provider.createWorkspace());
    renameSync(workspace.rootDir, `${workspace.rootDir}-original`);
    symlinkSync(`${workspace.rootDir}-original`, workspace.rootDir);
    await unchangedRefusal(f, () => owner.provider.destroyWorkspace(workspace));
    await unchangedRefusal(f, () => recovery.provider.recoverWorkspaceCleanup(workspace, options(f)));
    rmSync(workspace.rootDir); renameSync(`${workspace.rootDir}-original`, workspace.rootDir);
  });
});

import { symlinkSync } from "node:fs";
