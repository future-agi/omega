import { constants, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { chmod, open } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ownField } from "../../own-fields.js";
import { createContainerSandboxProvider } from "./provider.js";
import { ContainerSandboxError, type ContainerWorkspaceRemovalTarget } from "./types.js";
import { fixture, observedProvider, options, markerPath, trashPath, preparationCount, snapshot, cleanFixture,
  deadline, attempt, success, typedRefusal, type PreparationFixture } from "./removal-preparation.fixture.js";

const fixtures: PreparationFixture[] = [];
function fresh(): PreparationFixture { const f = fixture(); fixtures.push(f); return f; }
afterEach(() => { for (const f of fixtures.splice(0)) cleanFixture(f); });
const linuxNonRoot = process.platform === "linux" && typeof process.geteuid === "function" && process.geteuid() !== 0;

/** A non-root owner can chmod its mode-000 inode through a validated O_PATH descriptor on Linux. This models the
 * binding/validation/mutation contract without sudo, chown, or an unqualified helper container. No target pathname is
 * reused after binding, and the known child is separately opened O_DIRECTORY|O_NOFOLLOW before mutation.
 */
async function repairBoundDirectory(target: ContainerWorkspaceRemovalTarget, lockedChild = false): Promise<void> {
  const bound = await deadline(open(ownField(target, "path")!, 0o10000000 | constants.O_DIRECTORY | constants.O_NOFOLLOW));
  try {
    const info = await deadline(bound.stat({ bigint: true }));
    if (!info.isDirectory() || info.dev.toString() !== ownField(target, "device") || info.ino.toString() !== ownField(target, "inode")) {
      throw new ContainerSandboxError("unsafe_destroy", "Conforming test preparer refused a changed binding.");
    }
    const boundPath = `/proc/self/fd/${String(bound.fd)}`;
    await deadline(chmod(boundPath, 0o700));
    if (lockedChild) {
      const child = await deadline(open(`${boundPath}/locked`, 0o10000000 | constants.O_DIRECTORY | constants.O_NOFOLLOW));
      try { await deadline(chmod(`/proc/self/fd/${String(child.fd)}`, 0o700)); }
      finally { await deadline(child.close()); }
    }
  } finally { await deadline(bound.close()); }
}

// Reason for skips is in the suite name: root bypasses EACCES and non-Linux lacks O_PATH and /proc descriptor bindings.
describe.skipIf(!linuxNonRoot)("requires Linux non-root euid: unreadable live roots and exact-trash repair", () => {
  for (const entry of ["destroy", "recover"] as const) {
    it(`${entry}: mode-000 live root reaches a conforming preparation and is removed`, async () => {
      const f = fresh(), owner = observedProvider(f, repairBoundDirectory), recovery = observedProvider(f, repairBoundDirectory);
      const workspace = await success(() => owner.provider.createWorkspace({ files: { "keep": "fixture" } }));
      const identity = lstatSync(workspace.rootDir, { bigint: true }); chmodSync(workspace.rootDir, 0o000);
      await success(() => entry === "destroy" ? owner.provider.destroyWorkspace(workspace) : recovery.provider.recoverWorkspaceCleanup(workspace, options(f)));
      const seen = entry === "destroy" ? owner.seen : recovery.seen;
      expect(preparationCount(f) === 1 && seen[0]?.location === "root", "permission-independent pre-proof reaches exactly one root preparation").toBe(true);
      expect(seen[0]?.device === identity.dev.toString() && seen[0]?.inode === identity.ino.toString(), "O_PATH preparation receives the original root identity").toBe(true);
      expect(!existsSync(workspace.rootDir) && !existsSync(markerPath(f, workspace)), "permission repair permits normal removal and settlement").toBe(true);
    });

    it(`${entry}: without an installed preparation a mode-000 live root refuses before even creating trash`, async () => {
      const f = fresh();
      // Deliberate negative control: these two providers have NO callback, unlike every authority-matrix provider.
      const config = { baseDir: f.baseDir, binaryPath: f.runtime, workspaceDeletion: { mode: "portable" as const } };
      const owner = createContainerSandboxProvider(config), recovery = createContainerSandboxProvider(config);
      const workspace = await success(() => owner.createWorkspace({ files: { "keep": "fixture" } }));
      chmodSync(workspace.rootDir, 0o000); const before = snapshot(f.baseDir);
      const operation = () => entry === "destroy" ? owner.destroyWorkspace(workspace) : recovery.recoverWorkspaceCleanup(workspace, options(f));
      expect(await typedRefusal(operation), "no-preparer cleanup refuses unreadable root").toBe(true);
      expect(snapshot(f.baseDir) === before && existsSync(markerPath(f, workspace)), "no-preparer refusal does not rename, remove, settle or create trash").toBe(true);
      chmodSync(workspace.rootDir, 0o700); await success(operation);
      expect(!existsSync(workspace.rootDir), "the no-preparer refusal remains retryable").toBe(true);
    });

    it(`${entry}: a successful no-op callback cannot bypass the readable post-preparation mount proof`, async () => {
      const f = fresh(), owner = observedProvider(f), recovery = observedProvider(f);
      const workspace = await success(() => owner.provider.createWorkspace({ files: { "keep": "fixture" } }));
      chmodSync(workspace.rootDir, 0o000);
      const original = lstatSync(workspace.rootDir, { bigint: true }).ino, marker = readFileSync(markerPath(f, workspace));
      const operation = () => entry === "destroy" ? owner.provider.destroyWorkspace(workspace) : recovery.provider.recoverWorkspaceCleanup(workspace, options(f));
      expect(await typedRefusal(operation), "a callback that did not repair read access cannot authorize a move").toBe(true);
      expect(preparationCount(f) === 1 && lstatSync(workspace.rootDir, { bigint: true }).ino === original, "post-proof fails after preparation but before rename").toBe(true);
      expect(readFileSync(markerPath(f, workspace)).equals(marker), "post-proof refusal retains the durable marker").toBe(true);
      chmodSync(workspace.rootDir, 0o700); await success(operation);
    });

    it(`${entry}: exact-trash preparation failure changes nothing and a bound retry repairs only that trash entry`, async () => {
      const f = fresh(); let failTrash = true;
      const callback = async (target: ContainerWorkspaceRemovalTarget): Promise<void> => {
        if (target.location !== "trash") return;
        if (failTrash) throw new Error("transient trash preparation failure");
        await repairBoundDirectory(target, true);
      };
      const owner = observedProvider(f, callback), recovery = observedProvider(f, callback);
      const workspace = await success(() => owner.provider.createWorkspace());
      mkdirSync(path.join(workspace.rootDir, "locked"), { mode: 0o700 });
      writeFileSync(path.join(workspace.rootDir, "locked", "keep"), "fixture");
      chmodSync(path.join(workspace.rootDir, "locked"), 0o000);
      const exact = trashPath(f, workspace);
      const first = await attempt(() => owner.provider.destroyWorkspace(workspace));
      expect(!first.ok && !existsSync(workspace.rootDir) && existsSync(exact), "real permission failure leaves the original inode in exact trash").toBe(true);
      const before = snapshot(f.baseDir), marker = readFileSync(markerPath(f, workspace));
      const operation = () => entry === "destroy" ? owner.provider.destroyWorkspace(workspace) : recovery.provider.recoverWorkspaceCleanup(workspace, options(f));
      const failed = await attempt(operation);
      expect(!failed.ok && snapshot(f.baseDir) === before, "trash callback failure causes no rename, removal or ledger change").toBe(true);
      expect(readFileSync(markerPath(f, workspace)).equals(marker), "trash callback failure retains durable cleanup authority").toBe(true);
      const failedTarget = entry === "destroy" ? owner.seen[1] : recovery.seen[0];
      expect(failedTarget?.location === "trash" && failedTarget.path === exact, "Core selects the one exact trash entry, not a scan").toBe(true);
      failTrash = false; await success(operation);
      expect(!existsSync(exact) && !existsSync(markerPath(f, workspace)) && preparationCount(f) === 3, "one root attempt and two exact-trash preparations settle only on success").toBe(true);
    });

    it(`${entry}: trash-location post-callback identity re-proof rejects a replacement and retains retryable authority`, async () => {
      const f = fresh(); let swap = true, replacementBefore = "";
      const callback = async (target: ContainerWorkspaceRemovalTarget): Promise<void> => {
        if (target.location !== "trash") return;
        if (!swap) { await repairBoundDirectory(target, true); return; }
        renameSync(target.path, `${target.path}-original`); mkdirSync(target.path, { mode: 0o700 });
        writeFileSync(path.join(target.path, "keep"), "replacement"); replacementBefore = snapshot(target.path);
      };
      const owner = observedProvider(f, callback), recovery = observedProvider(f, callback);
      const workspace = await success(() => owner.provider.createWorkspace());
      mkdirSync(path.join(workspace.rootDir, "locked"), { mode: 0o700 });
      writeFileSync(path.join(workspace.rootDir, "locked", "keep"), "fixture"); chmodSync(path.join(workspace.rootDir, "locked"), 0o000);
      expect(!(await attempt(() => owner.provider.destroyWorkspace(workspace))).ok, "real removal failure establishes trash debt").toBe(true);
      const exact = trashPath(f, workspace), operation = () => entry === "destroy" ? owner.provider.destroyWorkspace(workspace) : recovery.provider.recoverWorkspaceCleanup(workspace, options(f));
      expect(await typedRefusal(operation, ["unsafe_destroy"]), "Core re-proves trash identity after the callback").toBe(true);
      expect(snapshot(exact) === replacementBefore && existsSync(`${exact}-original`) && existsSync(markerPath(f, workspace)), "re-proof refusal changes neither replacement nor displaced original and retains marker").toBe(true);
      rmSync(exact, { recursive: true }); renameSync(`${exact}-original`, exact); swap = false;
      await success(operation);
      expect(!existsSync(exact), "restored exact trash identity remains retryable").toBe(true);
    });
  }
});
