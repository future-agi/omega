// Authority-bound removal preparation: real host files and a stateful Docker-shaped CLI, not a daemon qualification.
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createContainerSandboxProvider } from "./provider.js";

const fixtures: PreparationFixture[] = [];
function fresh(): PreparationFixture { const f = fixture(); fixtures.push(f); return f; }
afterEach(() => { for (const f of fixtures.splice(0)) cleanFixture(f); });

function removalProvedBeforePreparation(f: PreparationFixture, ids: readonly string[]): boolean {
  const events = runtimeEvents(f);
  return runtimeEmpty(f) && ids.every((id) => {
    const inspected = events.indexOf(`inspect:found:${id}`), removed = events.indexOf(`rm:${id}`);
    const absent = events.indexOf(`inspect:absent:${id}`);
    return inspected >= 0 && removed > inspected && absent > removed && events.slice(absent + 1).includes("ps:empty");
  });
}

describe.skipIf(process.platform === "win32")("authority-bound workspace removal preparation", () => {
  it("destroy prepares the frozen live-root target only after actual container removal and absence verification", async () => {
    const f = fresh(); let ids: string[] = [], ordered = false;
    const p = observedProvider(f, async (target) => {
      ordered = removalProvedBeforePreparation(f, ids) && existsSync(target.path);
    });
    const workspace = await success(() => p.provider.createWorkspace());
    const before = lstatSync(workspace.rootDir, { bigint: true });
    ids = [addContainer(f, workspace)];
    await success(() => p.provider.destroyWorkspace(workspace));
    expect(p.seen.length === 1 && ordered, "one preparation follows exact-ID removal and positive absence proof").toBe(true);
    const target = p.seen[0]!;
    expect(Object.isFrozen(target), "the Core-built target is frozen").toBe(true);
    expect(target.location === "root" && target.path === workspace.rootDir && target.reason === "destroy", "the target is the still-live root").toBe(true);
    expect(target.device === before.dev.toString() && target.inode === before.ino.toString(), "the target carries the proved inode and device").toBe(true);
    expect(target.workspaceId === workspace.id && target.ownershipScope === "container", "target authority comes from Core").toBe(true);
    expect(!existsSync(workspace.rootDir) && !existsSync(markerPath(f, workspace)), "successful removal settles root and marker").toBe(true);
    await success(() => p.provider.destroyWorkspace(workspace));
    expect(p.seen.length === 1, "an exact disposed handle has no second preparation").toBe(true);
  });

  it("fresh-provider recovery removes every retained epoch before cleanup-recovery preparation", async () => {
    const f = fresh(), owner = observedProvider(f), handoff = observedProvider(f);
    const original = await success(() => owner.provider.createWorkspace());
    const prepared = await success(() => handoff.provider.prepareWorkspaceAdoption(original, options(f)));
    const ids = [addContainer(f, original, "a"), addContainer(f, prepared, "b")];
    let ordered = false;
    const recovery = observedProvider(f, async () => { ordered = removalProvedBeforePreparation(f, ids); });
    // A prepared source epoch remains cleanup-authorized. Recovery commits the actual target epoch under G7.
    await success(() => recovery.provider.recoverWorkspaceCleanup(original, options(f)));
    expect(ordered && recovery.seen.length === 1 && recovery.seen[0]?.reason === "cleanup-recovery", "all epochs are gone before one recovery call").toBe(true);
    expect(owner.seen.length === 0 && handoff.seen.length === 0, "earlier providers did not prepare removal").toBe(true);
    expect(!existsSync(original.rootDir), "recovery removed the live root").toBe(true);
  });

  for (const entry of ["destroy", "recover"] as const) {
    it.each(["ps-unavailable", "rm-fails", "survives", "absence-unavailable", "late-survivor"] as const)(`${entry}: runtime %s suppresses preparation and retains host authority`, async (failure) => {
      const f = fresh(), owner = observedProvider(f), recovery = observedProvider(f);
      const workspace = await success(() => owner.provider.createWorkspace());
      addContainer(f, workspace); setRuntimeFailure(f, failure);
      const before = snapshot(f.baseDir);
      const operation = () => entry === "destroy" ? owner.provider.destroyWorkspace(workspace) : recovery.provider.recoverWorkspaceCleanup(workspace, options(f));
      expect(await typedRefusal(operation, ["unsafe_destroy"]), "unproved runtime removal is a typed refusal").toBe(true);
      expect(snapshot(f.baseDir) === before, "runtime refusal preserves filesystem and ledger bytes").toBe(true);
      expect(preparationCount(f) === 0, "no provider prepares when runtime removal is unproved").toBe(true);
      if (failure === "survives" || failure === "rm-fails") {
        expect(!runtimeEmpty(f), "the surviving container remains represented by the fake runtime").toBe(true);
      }
      setRuntimeFailure(f, "none");
      await success(operation);
      expect(preparationCount(f) === 1 && !existsSync(workspace.rootDir), "the same authority remains retryable after runtime repair").toBe(true);
    });
  }

  it("preparation failure retains the same root, marker, registration and ledger for retry", async () => {
    const f = fresh(); let fail = true;
    const p = observedProvider(f, async () => { if (fail) throw new Error("transient preparation failure"); });
    const workspace = await success(() => p.provider.createAllocatedWorkspace(request(f), { files: { "keep.txt": "fixture" } }));
    const rootBefore = snapshot(workspace.rootDir), markerBefore = readFileSync(markerPath(f, workspace));
    const result = await attempt(() => p.provider.destroyWorkspace(workspace));
    expect(!result.ok, "preparation failure rejects removal").toBe(true);
    expect(snapshot(workspace.rootDir) === rootBefore && readFileSync(markerPath(f, workspace)).equals(markerBefore), "failure leaves root and marker byte-identical").toBe(true);
    const rows = await success(() => p.provider.listWorkspaceAllocations(options(f)));
    expect(rows.length === 1 && rows[0]?.phase === "returned", "failure did not settle the allocation").toBe(true);
    fail = false;
    await success(() => p.provider.destroyWorkspace(workspace));
    expect(p.seen.length === 2 && !existsSync(workspace.rootDir), "canonical-handle retry kept registration and prepared again").toBe(true);
    expect((await success(() => p.provider.reconcileWorkspaceAllocation(request(f)))).state === "absent", "only success settles the allocation").toBe(true);
  });

  for (const entry of ["destroy", "recover"] as const) {
    it(`${entry}: a conforming binder refuses a swapped inode without mutating the replacement`, async () => {
      const f = fresh(), owner = observedProvider(f); let mutate = true, replacementBefore = "";
      const callback = async (target: ContainerWorkspaceRemovalTarget): Promise<void> => {
        if (!mutate) return;
        renameSync(target.path, `${target.path}-original`); mkdirSync(target.path, { mode: 0o755 });
        writeFileSync(path.join(target.path, "keep"), "replacement"); replacementBefore = snapshot(target.path);
        const bound = await bindContainerWorkspaceRemovalTarget(target);
        try { await bound.chmod(0o700); } finally { await bound.close(); }
      };
      const active = entry === "destroy" ? observedProvider(f, callback) : owner;
      const workspace = await success(() => active.provider.createWorkspace());
      const recovery = observedProvider(f, callback);
      const operation = () => entry === "destroy" ? active.provider.destroyWorkspace(workspace) : recovery.provider.recoverWorkspaceCleanup(workspace, options(f));
      expect(await typedRefusal(operation, ["unsafe_destroy"]), "binding rejects the inode substitution").toBe(true);
      expect(snapshot(workspace.rootDir) === replacementBefore && existsSync(`${workspace.rootDir}-original`), "replacement and displaced original remain untouched by Core").toBe(true);
      rmSync(workspace.rootDir, { recursive: true }); renameSync(`${workspace.rootDir}-original`, workspace.rootDir); mutate = false;
      await success(operation);
      expect(!existsSync(workspace.rootDir), "the retained authority retries after restoring the original inode").toBe(true);
    });

    it(`${entry}: Core re-proves root identity even when a nonconforming preparation returns success after swapping it`, async () => {
      const f = fresh(); let mutate = true, replacementBefore = "";
      const callback = async (target: ContainerWorkspaceRemovalTarget): Promise<void> => {
        if (!mutate) return;
        renameSync(target.path, `${target.path}-original`); mkdirSync(target.path, { mode: 0o700 });
        writeFileSync(path.join(target.path, "keep"), "replacement"); replacementBefore = snapshot(target.path);
      };
      const owner = observedProvider(f, callback), recovery = observedProvider(f, callback);
      const workspace = await success(() => owner.provider.createWorkspace());
      const operation = () => entry === "destroy" ? owner.provider.destroyWorkspace(workspace) : recovery.provider.recoverWorkspaceCleanup(workspace, options(f));
      expect(await typedRefusal(operation, ["unsafe_destroy"]), "post-callback inode re-proof refuses the replacement").toBe(true);
      expect(snapshot(workspace.rootDir) === replacementBefore && existsSync(markerPath(f, workspace)), "re-proof failure retains replacement and marker").toBe(true);
      rmSync(workspace.rootDir, { recursive: true }); renameSync(`${workspace.rootDir}-original`, workspace.rootDir); mutate = false;
      await success(operation);
    });
  }

  it("post-registration creation rollback prepares once with creation-rollback and retains a terminal allocation fact", async () => {
    const f = fresh(), p = observedProvider(f);
    expect(await typedRefusal(() => p.provider.createWorkspace({ files: { "../escape.txt": "fixture" } }), ["path_escape"]), "invalid seeding aborts creation").toBe(true);
    expect(p.seen.length === 1 && p.seen[0]?.reason === "creation-rollback", "registered rollback retains its preparation call point").toBe(true);
    expect(!existsSync(p.seen[0]!.path), "registered rollback removed its root").toBe(true);
    const rows = await success(() => p.provider.listWorkspaceAllocations(options(f)));
    expect(rows.length === 1 && rows[0]?.phase === "settled", "repair-one permanent nonreuse survives creation rollback").toBe(true);
  });

  it("configuration rejects a non-function preparation with invalid_config", () => {
    const f = fresh(); let refused = false;
    try {
      createContainerSandboxProvider({ baseDir: f.baseDir, binaryPath: f.runtime,
        // @ts-expect-error Deliberately invalid public constructor input; not a private authority cast.
        workspaceRemovalPreparation: "not a function" });
    } catch (error) { refused = hasCode(error, ["invalid_config"]); }
    expect(refused, "non-function preparation is a typed configuration refusal").toBe(true);
  });

  it("the reference binder validates a real directory and refuses a mismatched inode or final symlink", async () => {
    const f = fresh(), p = observedProvider(f), workspace = await success(() => p.provider.createWorkspace());
    const info = lstatSync(workspace.rootDir, { bigint: true });
    const target: ContainerWorkspaceRemovalTarget = { workspaceId: workspace.id, location: "root", path: workspace.rootDir,
      device: info.dev.toString(), inode: info.ino.toString(), ownershipScope: "container", reason: "destroy" };
    const bound = await success(() => bindContainerWorkspaceRemovalTarget(target)); await success(() => bound.close());
    expect(await typedRefusal(() => bindContainerWorkspaceRemovalTarget({ ...target, inode: (info.ino + 1n).toString() }), ["unsafe_destroy"]), "binding rejects mismatched identity").toBe(true);
    const link = path.join(f.scratch, "binding-link"); symlinkSync(workspace.rootDir, link);
    const before = snapshot(workspace.rootDir), result = await attempt(() => bindContainerWorkspaceRemovalTarget({ ...target, path: link }));
    expect(!result.ok && snapshot(workspace.rootDir) === before, "binding never follows a final-component symlink").toBe(true);
    expect((statSync(workspace.rootDir).mode & 0o777) === 0o700, "binder refusals did not alter the target mode").toBe(true);
    chmodSync(workspace.rootDir, 0o700); await success(() => p.provider.destroyWorkspace(workspace));
  });
});

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import type { ContainerWorkspaceRemovalTarget } from "./types.js";
import { bindContainerWorkspaceRemovalTarget } from "./workspace-fs.js";
import { fixture, observedProvider, options, request, markerPath, preparationCount, runtimeEvents, addContainer, setRuntimeFailure, runtimeEmpty,
  snapshot, cleanFixture, attempt, success, hasCode, typedRefusal, type PreparationFixture } from "./removal-preparation.fixture.js";
