/**
 * A sandbox comes back from a snapshot with its links, its empty folders and the dates of its files, and never with a
 * link that leads out of its workspace.
 */
import { spawnSync } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createArtifactFs, type ArtifactFS } from "../../harness-os-artifact-fs.js";
import { createContainerSandboxProvider } from "../../harness-os-sandbox-docker.js";
import { createLocalSandboxProvider, type SandboxProvider } from "../../harness-os-sandbox.js";
import {
  cleanFixture,
  fixture,
  type PreparationFixture,
} from "../sandbox-docker/removal-preparation.fixture.js";
import { createManagedSandbox } from "./lifecycle.js";
import {
  restoreSnapshotFiles,
  restoreSnapshotWorkspace,
  type SnapshotManifest,
} from "./snapshot.js";
import { OMEGA_MANAGED_SANDBOX_SNAPSHOT_PROTOCOL } from "./types.js";

// Each container step starts processes of its own, which takes long on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const OLD = new Date("2019-03-04T05:06:07.089Z");
const BEFORE_1970 = new Date("1965-04-03T02:01:00.987Z");
let base: string;
let outside: string;
let runtime: PreparationFixture;
let artifacts: ArtifactFS;

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), "omega-snapshot-links-")));
  outside = path.join(base, "outside");
  await mkdir(outside);
  await writeFile(path.join(outside, "secret"), "SECRET-OF-THE-HOST");
  runtime = fixture();
  artifacts = createArtifactFs({ root: path.join(base, "artifacts") });
});
afterEach(async () => {
  expect(await readdir(outside)).toEqual(["secret"]);
  cleanFixture(runtime);
  await rm(base, { recursive: true, force: true });
});

type Kind = "local" | "container";
/** The container provider has a stand-in for the Docker command: a container only mounts the folder on this host. */
const providerOf = (kind: Kind): SandboxProvider =>
  kind === "local"
    ? createLocalSandboxProvider({ baseDir: path.join(base, "local") })
    : createContainerSandboxProvider({ baseDir: runtime.baseDir, binaryPath: runtime.runtime });
const managedOf = (kind: Kind) =>
  createManagedSandbox({
    provider: providerOf(kind),
    artifacts,
    rootDir: path.join(base, "managed"),
  });
const at = (rootDir: string, name: string): string => path.join(rootDir, name);
const manifestOf = async (ref: Parameters<ArtifactFS["getText"]>[0]) =>
  JSON.parse(await artifacts.getText(ref)) as SnapshotManifest;

describe.skipIf(process.platform === "win32").each(["local", "container"] as const)(
  "what a snapshot keeps: %s provider",
  (kind) => {
    it("brings links, empty folders and dates back after a sleep, and into a copy", async () => {
      const managed = managedOf(kind);
      const { workspace } = await managed.allocate({
        id: "links",
        spec: { files: { "lib/tool/cli.js": "run", "real.txt": "hello", "ro/a": "a" } },
      });
      const root = await realpath(workspace!.rootDir);
      const inside = (rootDir: string): string =>
        kind === "container" ? "/workspace/real.txt" : at(rootDir, "real.txt");
      const links = (rootDir: string): Record<string, string> => ({
        "lib/.bin/tool": "../tool/cli.js",
        "ro/up": "../real.txt",
        "to-folder": "lib",
        through: "to-folder/.bin/tool",
        nowhere: "missing.txt",
        "name with \u00fc \u4e2d": "real.txt",
        absolute: inside(rootDir),
      });
      await mkdir(at(root, "lib/.bin"));
      await mkdir(at(root, "empty/deep"), { recursive: true });
      for (const [name, target] of Object.entries(links(root)))
        await symlink(target, at(root, name));
      await chmod(at(root, "ro"), 0o555);
      const dates = {
        "real.txt": OLD,
        "empty/deep": OLD,
        ro: OLD,
        "ro/a": BEFORE_1970,
        lib: BEFORE_1970,
      };
      for (const [name, date] of Object.entries(dates)) await utimes(at(root, name), date, date);

      const check = async (rootDir: string): Promise<void> => {
        for (const [name, target] of Object.entries(links(rootDir)))
          expect([name, await readlink(at(rootDir, name))]).toEqual([name, target]);
        expect(await readFile(at(rootDir, "through"), "utf8")).toBe("run");
        expect(await readdir(at(rootDir, "empty/deep"))).toEqual([]);
        for (const [name, date] of Object.entries(dates))
          expect([name, Math.round((await lstat(at(rootDir, name))).mtimeMs)]).toEqual([
            name,
            date.getTime(),
          ]);
        expect((await lstat(at(rootDir, "ro"))).mode & 0o777).toBe(0o555);
      };
      await check(root);
      // Several sleeps, so that a date that is a little off each time would show.
      for (let round = 0; round < 3; round += 1) {
        const slept = await managed.hibernate("links");
        expect(slept.snapshotRef!.metadata).not.toHaveProperty("leftOutCount");
        await check((await managed.resume("links")).workspace!.rootDir);
      }
      const contents = await restoreSnapshotWorkspace(
        artifacts,
        managed.get("links")!.snapshotRef!,
        { tenantId: "local", sandboxId: "links" },
      );
      const copy = await managed.allocate({ id: "copy", spec: { ...contents } });
      await check(copy.workspace!.rootDir);
      await managed.destroy("copy");
      await managed.destroy("links");
    });

    it("does not keep a link that leaves the workspace, says so, and still sleeps", async () => {
      const managed = managedOf(kind);
      const { workspace } = await managed.allocate({
        id: "leaves",
        spec: { files: { "keep.txt": "k" } },
      });
      const root = workspace!.rootDir;
      const leaving = {
        absolute: path.join(outside, "secret"),
        above: `../../${path.basename(base)}/outside/secret`,
        folder: outside,
        through: "folder/secret",
        circle: "circle",
      };
      for (const [name, target] of Object.entries(leaving)) await symlink(target, at(root, name));
      await symlink("keep.txt", at(root, "stays"));

      const slept = await managed.hibernate("leaves");
      expect(slept.snapshotRef!.metadata).toMatchObject({
        fileCount: 1,
        leftOutCount: 5,
        leftOut: Object.entries(leaving)
          .map(([name, target]) => `${name} -> ${target}`)
          .sort(),
      });
      const manifest = await manifestOf(slept.snapshotRef!);
      expect(manifest.links).toEqual([{ path: "stays", target: "keep.txt" }]);
      expect(manifest.leftOut?.map((entry) => entry.path)).toEqual(Object.keys(leaving).sort());
      const back = await managed.resume("leaves");
      expect((await readdir(back.workspace!.rootDir)).sort()).toEqual(["keep.txt", "stays"]);
      await managed.destroy("leaves");
    });

    it.skipIf(process.platform !== "linux")(
      "names a pipe, and a link whose target is not valid UTF-8",
      async () => {
        const managed = managedOf(kind);
        const { workspace } = await managed.allocate({ id: "odd", spec: { files: { a: "a" } } });
        const root = workspace!.rootDir;
        expect(spawnSync("mkfifo", [at(root, "pipe")]).status).toBe(0);
        await symlink(Buffer.from([0x61, 0xff]), at(root, "bytes"));
        await symlink("a\uFFFD", at(root, "letter"));
        const slept = await managed.hibernate("odd");
        expect(slept.snapshotRef!.metadata).toMatchObject({
          leftOutCount: 2,
          leftOut: ["bytes -> a\uFFFD", "pipe"],
        });
        const back = (await managed.resume("odd")).workspace!.rootDir;
        expect((await readdir(back)).sort()).toEqual(["a", "letter"]);
        expect(await readlink(at(back, "letter"))).toBe("a\uFFFD");
        await managed.destroy("odd");
      },
    );

    it("keeps names with spaces, line breaks and letters of any language", async () => {
      const managed = managedOf(kind);
      const names = [
        "with space.txt",
        "line\nbreak.txt",
        "folder\r\nname/a\tb.txt",
        "gr\u00f6\u00dfe-\u65e5\u672c\u8a9e/\u00df.txt",
      ];
      const { workspace } = await managed.allocate({
        id: "names",
        spec: { files: Object.fromEntries(names.map((name) => [name, name])) },
      });
      await symlink("line\nbreak.txt", at(workspace!.rootDir, "to\nit"));
      await managed.hibernate("names");
      const root = (await managed.resume("names")).workspace!.rootDir;
      for (const name of names) expect(await readFile(at(root, name), "utf8")).toBe(name);
      expect(await readFile(at(root, "to\nit"), "utf8")).toBe("line\nbreak.txt");
      await managed.destroy("names");
    });

    it("keeps other control characters in the name of a file, a folder and a link", async () => {
      const managed = managedOf(kind);
      const { workspace } = await managed.allocate({ id: "bell", spec: { files: { a: "a" } } });
      await writeFile(at(workspace!.rootDir, "x\u0007y"), "x");
      await mkdir(at(workspace!.rootDir, "empty\u001b\\folder"));
      await symlink("x\u0007y", at(workspace!.rootDir, "to\u0001it"));
      await managed.hibernate("bell");
      const root = (await managed.resume("bell")).workspace!.rootDir;
      expect(await readFile(at(root, "to\u0001it"), "utf8")).toBe("x");
      expect(await readdir(at(root, "empty\u001b\\folder"))).toEqual([]);
      await managed.destroy("bell");
    });

    it("names the first 20 of many, and all in the snapshot", async () => {
      const managed = managedOf(kind);
      const { workspace } = await managed.allocate({ id: "many", spec: { files: { a: "a" } } });
      for (let index = 0; index < 25; index += 1)
        await symlink("/etc", at(workspace!.rootDir, `l${String(index).padStart(2, "0")}`));
      const ref = await managed.snapshot("many");
      expect(ref.metadata).toMatchObject({ leftOutCount: 25 });
      expect(ref.metadata!["leftOut"]).toHaveLength(20);
      expect((await manifestOf(ref)).leftOut).toHaveLength(25);
      await managed.destroy("many");
    });

    it.skipIf(process.getuid?.() === 0).each([0o000, 0o400])(
      "names a folder it cannot read (mode %o)",
      async (mode) => {
        const managed = managedOf(kind);
        const { workspace } = await managed.allocate({
          id: "closed",
          spec: { files: { a: "a", "closed/file": "x" } },
        });
        await chmod(at(workspace!.rootDir, "closed"), mode);
        try {
          expect((await managed.snapshot("closed")).metadata).toMatchObject({
            leftOutCount: 1,
            leftOut: ["closed"],
          });
        } finally {
          await chmod(at(workspace!.rootDir, "closed"), 0o700);
        }
        await managed.destroy("closed");
      },
    );

    it.skipIf(process.getuid?.() === 0)(
      "does not take a workspace it cannot read for an empty one",
      async () => {
        const managed = managedOf(kind);
        const { workspace } = await managed.allocate({ id: "shut", spec: { files: { a: "a" } } });
        await chmod(workspace!.rootDir, 0o000);
        await expect(managed.hibernate("shut")).rejects.toThrow();
        await chmod(workspace!.rootDir, 0o700);
        expect(await readFile(at(workspace!.rootDir, "a"), "utf8")).toBe("a");
        expect(managed.get("shut")!.state).toBe("active");
        await managed.destroy("shut");
      },
    );

    it("gives the files of a new snapshot to a reader that asks for files alone", async () => {
      const managed = managedOf(kind);
      const { workspace } = await managed.allocate({
        id: "plain",
        spec: { files: { "a/b.sh": "b" }, fileModes: { "a/b.sh": 0o755 } },
      });
      await symlink("a", at(workspace!.rootDir, "link"));
      const modes: Record<string, number> = {};
      const files = await restoreSnapshotFiles(
        artifacts,
        await managed.snapshot("plain"),
        undefined,
        modes,
      );
      expect(Object.keys(files)).toEqual(["a/b.sh"]);
      expect(modes).toEqual({ "a/b.sh": 0o755 });
      await managed.destroy("plain");
    });
  },
);

describe.skipIf(process.platform === "win32")("the links of a Python environment", () => {
  const environment = {
    "env/bin/python": "python3",
    "env/bin/python3": "/usr/local/bin/python3",
    "env/lib64": "lib",
  };
  const files = { "env/pyvenv.cfg": "home = /usr/local/bin", "env/lib/site.py": "" };

  it("come back in a container, and are not kept where there is no image", async () => {
    const container = managedOf("container");
    const { workspace } = await container.allocate({
      id: "venv",
      spec: { files, directoryModes: { "env/bin": 0o755 }, links: environment },
    });
    for (const [name, target] of Object.entries(environment))
      expect(await readlink(at(workspace!.rootDir, name))).toBe(target);
    const slept = await container.hibernate("venv");
    expect(slept.snapshotRef!.metadata).not.toHaveProperty("leftOutCount");
    const back = await container.resume("venv");
    for (const [name, target] of Object.entries(environment))
      expect(await readlink(at(back.workspace!.rootDir, name))).toBe(target);

    // The same snapshot in a local sandbox: a link to the host's own interpreter would leave the workspace.
    const contents = await restoreSnapshotWorkspace(artifacts, slept.snapshotRef!);
    const local = providerOf("local");
    const copy = await local.createWorkspace({ ...contents });
    expect(await readdir(at(copy.rootDir, "env/bin"))).toEqual([]);
    expect(await readlink(at(copy.rootDir, "env/lib64"))).toBe("lib");
    await local.destroyWorkspace(copy);
    await container.destroy("venv");
  });

  it("are named by a local sandbox", async () => {
    const local = managedOf("local");
    const { workspace } = await local.allocate({ id: "venv", spec: { files } });
    await symlink("/usr/bin/python3", at(workspace!.rootDir, "python3"));
    expect((await local.snapshot("venv")).metadata).toMatchObject({
      leftOutCount: 1,
      leftOut: ["python3 -> /usr/bin/python3"],
    });
    await local.destroy("venv");
  });
});

describe("a snapshot that somebody changed", () => {
  const link = (name: string, target: unknown) => [{ path: name, target }];
  it.each<[string, Record<string, unknown>]>([
    ["links that are not a list", { links: "x" }],
    ["a link without a target", { links: [{ path: "a" }] }],
    ["a link with a target that is not text", { links: link("a", 7) }],
    ["the same link twice", { links: [...link("a", "x"), ...link("a", "y")] }],
    ["a link whose name leaves", { links: link("a/../../x", "y") }],
    ["a link with an absolute name", { links: link("/etc/cron.d/x", "y") }],
    ["a link to an absolute path", { links: link("a", "/etc") }],
    ["a link above the workspace", { links: link("a", "../x") }],
    ["a link that leaves, with a line break in its name", { links: link("a\n\u001b[2Jb", "/etc") }],
    [
      "a link above the workspace through another",
      { links: [...link("a", "."), ...link("b", "a/../x")] },
    ],
    [
      "a link that only looks like an interpreter's",
      { links: link("bin/python3", "/usr/bin/python3/../../../etc/shadow") },
    ],
    ["a link in a circle", { links: [...link("a", "b"), ...link("b", "a")] }],
    ["a link in place of a file", { links: link("run.sh", "x") }],
    ["a link with a file below it", { links: link("dir", "other") }],
    [
      "a link in place of a folder",
      { links: link("folder", "x"), directories: [{ path: "folder", mode: 0o700 }] },
    ],
    [
      "a link with a folder below it",
      { links: link("folder", "x"), directories: [{ path: "folder/below", mode: 0o700 }] },
    ],
    ["a link below a link", { links: [...link("a", "dir"), ...link("a/b", "x")] }],
    ["a link below a file", { links: link("run.sh/x", "y") }],
    [
      "a folder with a time that is not one",
      { directories: [{ path: "folder", mode: 0o700, mtimeMs: "now" }] },
    ],
    ["a time out of range", { directories: [{ path: "folder", mode: 0o700, mtimeMs: 1e300 }] }],
  ])("is refused before anything is made: %s", async (_label, fields) => {
    const file = await artifacts.put("content", { kind: "file" });
    const ref = await artifacts.put(
      JSON.stringify({
        protocol: OMEGA_MANAGED_SANDBOX_SNAPSHOT_PROTOCOL,
        tenantId: "local",
        sandboxId: "changed",
        sourceWorkspaceId: "old-workspace",
        createdAt: OLD.toISOString(),
        entries: [
          { path: "run.sh", ref: file },
          { path: "dir/file", ref: file },
        ],
        ...fields,
      }),
      { kind: "snapshot" },
    );
    await expect(restoreSnapshotWorkspace(artifacts, ref)).rejects.toMatchObject({
      code: "snapshot_corrupt",
      message: expect.not.stringContaining("\n"),
    });
  });
});
