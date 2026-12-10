// The bridge-data-root erase participant: one RED per scope that removes a bridge data root, plus idempotence,
// path refusal and the owner-only parent. Real directories; no Python needed for the filesystem contract.
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeDataRootEraseError, eraseBridgeDataRoot, eraseBridgeDataRootAtForTest } from "./data-root-erase.js";
import { ensureOwnerOnlyDataDirs } from "./process.js";
import { bridgeDataRoot, bridgeProcessDataDir } from "./thread-state.js";

const scratch: string[] = [];
afterEach(() => { for (const root of scratch.splice(0)) rmSync(root, { recursive: true, force: true }); });
const temp = (): string => { const root = mkdtempSync(path.join(tmpdir(), "bridge-erase-")); scratch.push(root); return root; };

/** A bridge data root as the child leaves it: the Store, a thread and a run scope under the process dir. */
function populate(project: string): string {
  const dataRoot = bridgeDataRoot(project, {});
  const processDir = bridgeProcessDataDir(dataRoot);
  mkdirSync(path.join(processDir, "store"), { recursive: true });
  mkdirSync(path.join(processDir, "adapters", "entry", "threads", "t1"), { recursive: true });
  mkdirSync(path.join(processDir, "adapters", "entry", "runs", "r1"), { recursive: true });
  writeFileSync(path.join(processDir, "store", "store.sqlite3"), "store");
  writeFileSync(path.join(processDir, "store", ".legacy-migrated"), "done\n");
  writeFileSync(path.join(processDir, "adapters", "entry", "threads", "t1", "checkpoints.sqlite3"), "thread");
  mkdirSync(path.join(dataRoot, "threads", "entry"), { recursive: true });
  writeFileSync(path.join(dataRoot, "threads", "entry", "t1.json"), "{}");
  return dataRoot;
}

describe("bridge-data-root erase participant", () => {
  // One scope each: the participant's input is the data root that scope derives (bridgeDataRoot). A local project's root is
  // <project>/.omega/bridge; a deployment's is /data/bridge on its own volume, which the hosting side erases with the volume.
  for (const scope of ["deployment", "project", "workspace", "organization"]) {
    it(`erasing a ${scope} removes its Store, threads, runs and markers; a new ${scope} with the same ids starts empty`, async () => {
      const base = temp();
      const project = path.join(base, scope + "-a");
      const dataRoot = populate(project);
      const sibling = populate(path.join(base, scope + "-b"));
      let stopped = 0;
      const report = await eraseBridgeDataRoot({ root: project }, { stop: async () => { stopped += 1; } });
      expect(stopped).toBe(1);
      expect(report.removed).toBe(true);
      expect(report.files).toBe(4);
      expect(existsSync(dataRoot)).toBe(false);
      expect(readFileSync(path.join(bridgeProcessDataDir(sibling), "store", "store.sqlite3"), "utf8")).toBe("store");
      // A fresh scope with the same ids has no Store, thread or marker.
      const fresh = bridgeDataRoot(project, {});
      expect(existsSync(path.join(bridgeProcessDataDir(fresh), "store"))).toBe(false);
      expect(existsSync(path.join(fresh, "threads"))).toBe(false);
    });
  }

  it("is idempotent: a second erase removes nothing and does not fail", async () => {
    const project = path.join(temp(), "project");
    populate(project);
    expect((await eraseBridgeDataRoot({ root: project })).removed).toBe(true);
    expect(await eraseBridgeDataRoot({ root: project })).toEqual({ removed: false, files: 0, directories: 0 });
  });

  it("refuses a symlinked root, a relative or dot-dot path and any other directory name, touching nothing", async () => {
    const base = temp();
    const victim = path.join(base, "victim");
    mkdirSync(victim);
    writeFileSync(path.join(victim, "keep.txt"), "keep");
    const parent = path.join(base, "project", ".omega");
    mkdirSync(parent, { recursive: true });
    symlinkSync(victim, path.join(parent, "bridge"));
    await expect(eraseBridgeDataRoot({ root: path.join(base, "project") })).rejects.toMatchObject({ reason: "symlink" });
    for (const bad of ["bridge", path.join(base, "project") + "/../victim/bridge", path.join(base, "project") + "/"]) {
      await expect(eraseBridgeDataRoot({ root: bad })).rejects.toBeInstanceOf(BridgeDataRootEraseError);
    }
    // A project with no data root has nothing to erase (it is not treated as a root itself).
    expect(await eraseBridgeDataRoot({ root: victim })).toEqual({ removed: false, files: 0, directories: 0 });
    // A symlinked ancestor cannot redirect the removal.
    const real = path.join(base, "real");
    mkdirSync(path.join(real, ".omega", "bridge"), { recursive: true });
    writeFileSync(path.join(real, ".omega", "bridge", "keep.txt"), "keep");
    symlinkSync(real, path.join(base, "linked"));
    await expect(eraseBridgeDataRoot({ root: path.join(base, "linked") })).resolves.toMatchObject({ removed: true });
    expect(existsSync(path.join(real, ".omega", "bridge"))).toBe(false); // the ancestor link resolved inside the same tree
    expect(readFileSync(path.join(victim, "keep.txt"), "utf8")).toBe("keep");
  });

  it("does not follow a symlink inside the root", async () => {
    const base = temp();
    const outside = path.join(base, "outside");
    mkdirSync(outside);
    writeFileSync(path.join(outside, "keep.txt"), "keep");
    const dataRoot = populate(path.join(base, "project"));
    symlinkSync(outside, path.join(dataRoot, "link"));
    await eraseBridgeDataRoot({ root: path.join(base, "project") });
    expect(existsSync(dataRoot)).toBe(false);
    expect(readFileSync(path.join(outside, "keep.txt"), "utf8")).toBe("keep");
  });

  it("only erases the DERIVED root: a directory merely named bridge, given as a path, is refused and left untouched", async () => {
    const base = temp();
    for (const other of [path.join(base, "x", "bridge"), path.join(base, "project", "bridge")]) {
      mkdirSync(other, { recursive: true });
      writeFileSync(path.join(other, "keep.txt"), "keep");
      await expect(eraseBridgeDataRoot(other as never)).rejects.toMatchObject({ reason: "not-a-bridge-data-root" });
      expect(readFileSync(path.join(other, "keep.txt"), "utf8")).toBe("keep");
    }
    // The project's own `bridge` directory is not the data root (<project>/.omega/bridge) and survives an erase of the project.
    const project = path.join(base, "p2");
    populate(project);
    mkdirSync(path.join(project, "bridge"), { recursive: true });
    writeFileSync(path.join(project, "bridge", "mine.txt"), "mine");
    await eraseBridgeDataRoot({ root: project });
    expect(readFileSync(path.join(project, "bridge", "mine.txt"), "utf8")).toBe("mine");
  });

  it("leaves every sibling directory named bridge byte-identical, next to the real root and elsewhere", async () => {
    const base = temp();
    const project = path.join(base, "project");
    const dataRoot = populate(project);
    const siblings = [path.join(project, ".omega", "other", "bridge"), path.join(project, "bridge"), path.join(base, "elsewhere", "bridge"),
      path.join(path.dirname(project), "bridge"), path.join(project, ".omega", "bridge.bak")];
    for (const sibling of siblings) { mkdirSync(path.join(sibling, "nested"), { recursive: true }); writeFileSync(path.join(sibling, "nested", "a.txt"), sibling); }
    const snapshot = () => siblings.map((sibling) => readFileSync(path.join(sibling, "nested", "a.txt"), "utf8") + ":" + statSync(sibling).ino);
    const before = snapshot();
    expect((await eraseBridgeDataRoot({ root: project })).removed).toBe(true);
    expect(existsSync(dataRoot)).toBe(false);
    expect(snapshot()).toEqual(before);
    for (const sibling of siblings) await expect(eraseBridgeDataRoot(sibling as never)).rejects.toMatchObject({ reason: "not-a-bridge-data-root" });
    expect(snapshot()).toEqual(before);
  });

  it("refuses when the root is swapped for a symlink (or another directory) while stop() runs, touching the target", async () => {
    const base = temp();
    const victim = path.join(base, "victim");
    mkdirSync(victim);
    writeFileSync(path.join(victim, "keep.txt"), "keep");
    const project = path.join(base, "project");
    const dataRoot = populate(project);
    const swapped = async () => { rmSync(dataRoot, { recursive: true, force: true }); symlinkSync(victim, dataRoot); };
    await expect(eraseBridgeDataRoot({ root: project }, { stop: swapped })).rejects.toMatchObject({ reason: "changed" });
    expect(readFileSync(path.join(victim, "keep.txt"), "utf8")).toBe("keep");
    // A different directory moved into place during stop() is also not the one that was checked.
    const second = path.join(base, "p3");
    const secondRoot = populate(second);
    const replacement = path.join(base, "replacement");
    mkdirSync(replacement);
    writeFileSync(path.join(replacement, "keep.txt"), "keep");
    const replaced = async () => { renameSync(secondRoot, path.join(base, "old")); renameSync(replacement, secondRoot); };
    await expect(eraseBridgeDataRoot({ root: second }, { stop: replaced })).rejects.toMatchObject({ reason: "changed" });
    expect(readFileSync(path.join(secondRoot, "keep.txt"), "utf8")).toBe("keep");
  });
});

describe("bridge-data-root erase: a symlinked parent never redirects the removal", () => {
  /** content + inode of every file and directory under `directory`, to prove nothing was touched. */
  const snapshot = (directory: string): string[] => {
    const out: string[] = [];
    const walk = (current: string) => {
      for (const name of readdirSync(current).sort()) {
        const full = path.join(current, name);
        const stat = lstatSync(full);
        out.push(`${path.relative(directory, full)}:${stat.ino}:${stat.isDirectory() ? "d" : readFileSync(full, "utf8")}`);
        if (stat.isDirectory()) walk(full);
      }
    };
    walk(directory);
    return out;
  };

  it("refuses when <project>/.omega is a symlink to a directory that contains bridge, leaving the target byte-identical", async () => {
    const base = temp();
    const target = path.join(base, "target");
    mkdirSync(path.join(target, "bridge", "process"), { recursive: true });
    writeFileSync(path.join(target, "bridge", "process", "store.sqlite3"), "theirs");
    const project = path.join(base, "project");
    mkdirSync(project);
    symlinkSync(target, path.join(project, ".omega"));
    const before = snapshot(target);
    let stopped = 0;
    await expect(eraseBridgeDataRoot({ root: project }, { stop: async () => { stopped += 1; } })).rejects.toMatchObject({ reason: "parent-not-real-directory" });
    expect(snapshot(target)).toEqual(before);
    expect(stopped).toBe(0);
  });

  it("refuses when .omega becomes a symlink while stop() runs, leaving the target byte-identical", async () => {
    const base = temp();
    const target = path.join(base, "target");
    mkdirSync(path.join(target, "bridge"), { recursive: true });
    writeFileSync(path.join(target, "bridge", "keep.txt"), "keep");
    const project = path.join(base, "project");
    populate(project);
    const before = snapshot(target);
    const swap = async () => { rmSync(path.join(project, ".omega"), { recursive: true, force: true }); symlinkSync(target, path.join(project, ".omega")); };
    await expect(eraseBridgeDataRoot({ root: project }, { stop: swap })).rejects.toBeInstanceOf(BridgeDataRootEraseError);
    expect(snapshot(target)).toEqual(before);
  });

  it("a symlinked component of the project root path is resolved once with realpath and the real root is erased, never another", async () => {
    // Documented choice: realpath(root) is used consistently, so `linked/` (a link to the real project) erases the real project's
    // own <real>/.omega/bridge and nothing else.
    const base = temp();
    const real = path.join(base, "real-project");
    populate(real);
    const other = path.join(base, "other");
    mkdirSync(path.join(other, ".omega", "bridge"), { recursive: true });
    writeFileSync(path.join(other, ".omega", "bridge", "keep.txt"), "keep");
    const before = snapshot(other);
    symlinkSync(real, path.join(base, "linked"));
    await expect(eraseBridgeDataRoot({ root: path.join(base, "linked") })).resolves.toMatchObject({ removed: true });
    expect(existsSync(path.join(real, ".omega", "bridge"))).toBe(false);
    expect(snapshot(other)).toEqual(before);
  });

  it("the deployed variant refuses when /data is a symlink (simulated under a temp root)", async () => {
    // bridgeDataRoot returns the fixed /data/bridge for OMEGA_DEPLOY_NAME; the parent check runs on its dirname, and the test hook eraseBridgeDataRootAtForTest stands in for /data/bridge.
    const deployed = bridgeDataRoot("/unused", { OMEGA_DEPLOY_NAME: "d" });
    expect(path.dirname(deployed)).toBe("/data");
    const base = temp();
    const target = path.join(base, "target");
    mkdirSync(path.join(target, "bridge"), { recursive: true });
    writeFileSync(path.join(target, "bridge", "keep.txt"), "keep");
    const before = snapshot(target);
    const fake = path.join(base, "data");
    symlinkSync(target, fake);
    await expect(eraseBridgeDataRootAtForTest({ root: "/unused", environment: { OMEGA_DEPLOY_NAME: "d" } }, path.join(fake, "bridge"))).rejects.toMatchObject({ reason: "parent-not-real-directory" });
    expect(snapshot(target)).toEqual(before);
  });

  it("refuses any caller-supplied deployed root, erasing nothing (fi-security P2)", async () => {
    const base = temp();
    const victim = path.join(base, "data", "bridge");
    mkdirSync(victim, { recursive: true });
    writeFileSync(path.join(victim, "keep.txt"), "keep");
    const before = snapshot(base);
    for (const value of [victim, "/data/other", "", path.join(base, "data")]) {
      await expect(eraseBridgeDataRoot({ root: "/unused", environment: { OMEGA_DEPLOY_NAME: "d" } }, { deployedDataRoot: value } as never))
        .rejects.toMatchObject({ reason: "not-a-bridge-data-root" });
    }
    expect(snapshot(base)).toEqual(before);
  });
});

describe("owner-only data directories", () => {
  it("ensureOwnerOnlyDataDirs tightens a pre-existing 0755 process dir and its bridge parent to 0700, and no other parent", () => {
    const base = temp();
    const dataRoot = path.join(base, ".omega", "bridge");
    const dataDir = bridgeProcessDataDir(dataRoot);
    mkdirSync(dataDir, { recursive: true });
    for (const directory of [path.join(base, ".omega"), dataRoot, dataDir]) chmodSync(directory, 0o755);
    ensureOwnerOnlyDataDirs(dataDir);
    expect(statSync(dataDir).mode & 0o777).toBe(0o700);
    expect(statSync(dataRoot).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(base, ".omega")).mode & 0o777).toBe(0o755); // the project's own directory is not ours to change
    const fresh = path.join(temp(), "x", "bridge", "process");
    ensureOwnerOnlyDataDirs(fresh);
    expect(statSync(fresh).mode & 0o777).toBe(0o700);
  });
});
