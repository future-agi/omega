import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createArtifactFs } from "../../harness-os-artifact-fs.js";
import { createContainerSandboxProvider } from "../../harness-os-sandbox-docker.js";
import { createLocalSandboxProvider } from "../../harness-os-sandbox.js";
import {
  cleanFixture,
  fixture,
  type PreparationFixture,
} from "../sandbox-docker/removal-preparation.fixture.js";
import { createManagedSandbox } from "./index.js";
import { shownPath } from "./shown-path.js";
import { isSafeSnapshotPath } from "./snapshot.js";
import type { ManagedWorkspaceFile, ManagedWorkspaceIo } from "./workspace-io.js";

// Each container step starts processes of its own, which takes long on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const roots: string[] = [];
const runtimes: PreparationFixture[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) cleanFixture(runtime);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** Legal file names on Linux and macOS, which a program in a sandbox can write. */
const NAMES = [
  "a\nb.txt",
  "a\r\nb.txt",
  "a\tb.txt",
  "bell\u0007.txt",
  "red\u001b[31m.txt",
  "del\u007f.txt",
  "back\\slash.txt",
  "..\\up.txt",
  "folder\nof two/lines.txt",
  "folder\\one/x.txt",
  "Bäder/\u{1F642} é.txt",
  "plain.txt",
];

/** A stand-in for the Docker command: a container only mounts the folder on this host. */
function containerProvider() {
  const runtime = fixture();
  runtimes.push(runtime);
  return createContainerSandboxProvider({
    baseDir: runtime.baseDir,
    binaryPath: runtime.runtime,
  });
}

async function sandbox(workspaceIo?: ManagedWorkspaceIo, container = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), "omega-snapshot-names-"));
  roots.push(root);
  const managed = createManagedSandbox({
    provider: container
      ? containerProvider()
      : createLocalSandboxProvider({ baseDir: path.join(root, "workspaces") }),
    artifacts: createArtifactFs({ root: path.join(root, "artifacts") }),
    rootDir: path.join(root, "managed"),
    ...(workspaceIo === undefined ? {} : { workspaceIo }),
  });
  const { workspace } = await managed.allocate({
    id: "names",
    spec: { files: { "seed.txt": "seed" } },
  });
  return { root, managed, dir: workspace!.rootDir };
}

/** A workspace I/O that keeps the files itself, as a remote computer does. */
function remoteIo(files: Map<string, ManagedWorkspaceFile>): ManagedWorkspaceIo {
  return {
    kind: "remote",
    async *readFiles() {
      yield* files.values();
    },
    async writeFiles(_workspace, written) {
      files.clear();
      for await (const file of written) files.set(file.path, file);
    },
  };
}

describe.skipIf(process.platform === "win32")(
  "file names a sandbox sleeps and wakes up with",
  () => {
    it.each(["local", "container"])(
      "keeps every name that stays in the workspace, byte for byte: %s provider",
      async (kind) => {
        const { managed, dir } = await sandbox(undefined, kind === "container");
        for (const name of NAMES) {
          await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
          await writeFile(path.join(dir, name), `text of ${name}`);
        }
        expect((await managed.hibernate("names")).state).toBe("hibernated");
        const awake = (await managed.resume("names")).workspace!.rootDir;
        for (const name of NAMES)
          expect(await readFile(path.join(awake, name), "utf8")).toBe(`text of ${name}`);
        await managed.destroy("names");
      },
    );

    it("keeps them through a workspace I/O of the app's own", async () => {
      const files = new Map<string, ManagedWorkspaceFile>();
      const { managed } = await sandbox(remoteIo(files));
      for (const name of NAMES)
        files.set(name, { path: name, bytes: Buffer.from(`text of ${name}`) });
      const before = [...files.keys()].sort();
      await managed.hibernate("names");
      files.clear();
      await managed.resume("names");
      expect([...files.keys()].sort()).toEqual(before);
      for (const name of NAMES)
        expect(Buffer.from(files.get(name)!.bytes).toString()).toBe(`text of ${name}`);
      await managed.destroy("names");
    });

    it("still refuses a path that leaves the workspace and says which, on one line", async () => {
      for (const unsafe of [
        "../out\n.txt",
        "/etc/passwd",
        "a/../../b",
        "a//b",
        "./a",
        "a/",
        "nul\0.txt",
        "",
        "a".repeat(4_097),
      ]) {
        expect(isSafeSnapshotPath(unsafe), JSON.stringify(unsafe)).toBe(false);
      }
      const files = new Map<string, ManagedWorkspaceFile>();
      const { managed } = await sandbox(remoteIo(files));
      files.set("x", { path: "../out\n\u001b[31m.txt", bytes: Buffer.from("x") });
      const refused = await managed.hibernate("names").catch((error: unknown) => error);
      expect(refused).toMatchObject({ code: "snapshot_corrupt" });
      expect((refused as Error).message).toContain("'../out\\u000a\\u001b[31m.txt'");
      expect(managed.get("names")?.state).toBe("active");
      files.clear();
      await managed.destroy("names");
      expect(shownPath("Bäder/\u{1F642} é.txt")).toBe("Bäder/\u{1F642} é.txt");
    });

    // macOS refuses such a name itself.
    it.skipIf(process.platform !== "linux").each(["local", "container"])(
      "leaves out a name that is not valid UTF-8, and says so: %s provider",
      async (kind) => {
        const { root, managed, dir } = await sandbox(undefined, kind === "container");
        const odd = (name: string) => Buffer.from(`${dir}/${name}`, "latin1");
        await writeFile(odd("caf\xe9.txt"), "lost");
        await mkdir(odd("d\n\xff"));
        await writeFile(odd("d\n\xff/in it.txt"), "lost");
        // Read as text, this name is the same as the next one, which can be kept.
        await writeFile(odd("a\xff"), "lost");
        await writeFile(path.join(dir, "a\ufffd"), "kept");
        const { state, snapshotRef } = await managed.hibernate("names");
        expect(state).toBe("hibernated");
        expect(snapshotRef?.metadata).toMatchObject({
          fileCount: 2,
          leftOutCount: 3,
          leftOut: ["a\ufffd", "caf\ufffd.txt", "d\\u000a\ufffd"],
        });
        const artifacts = createArtifactFs({ root: path.join(root, "artifacts") });
        expect(JSON.parse(await artifacts.getText(snapshotRef!)).leftOut).toEqual([
          { path: "a\ufffd" },
          { path: "caf\ufffd.txt" },
          { path: "d\n\ufffd" },
        ]);
        await expect(access(dir)).rejects.toMatchObject({ code: "ENOENT" });
        const awake = (await managed.resume("names")).workspace!.rootDir;
        expect((await readdir(awake)).sort()).toEqual(["a\ufffd", "seed.txt"]);
        expect(await readFile(path.join(awake, "a\ufffd"), "utf8")).toBe("kept");
        expect((await managed.hibernate("names")).snapshotRef?.metadata).not.toHaveProperty(
          "leftOut",
        );
        await managed.destroy("names");
      },
    );

    it.each(["local", "container"])(
      "sleeps with a read-only folder whose name is not valid UTF-8, or that is in one: %s provider",
      async (kind) => {
        const { managed, dir } = await sandbox(undefined, kind === "container");
        const odd = (name: string) => Buffer.from(`${dir}/${name}`, "latin1");
        await mkdir(odd("d\xff/in"), { recursive: true });
        await writeFile(odd("d\xff/in/x.txt"), "lost");
        for (const folder of ["d\xff/in", "d\xff"]) await chmod(odd(folder), 0o555);
        expect((await managed.hibernate("names")).snapshotRef?.metadata).toMatchObject({
          leftOut: ["d\ufffd"],
        });
        await expect(access(dir)).rejects.toMatchObject({ code: "ENOENT" });
        const awake = (await managed.resume("names")).workspace!.rootDir;
        expect(await readdir(awake)).toEqual(["seed.txt"]);
        await managed.destroy("names");
      },
    );

    it("says on one line which link it refuses, when links are asked to be refused", async () => {
      const link = "x\n\u001b[2Jfake line";
      const base = await mkdtemp(path.join(os.tmpdir(), "omega-snapshot-names-"));
      roots.push(base);
      const provider = createLocalSandboxProvider({ baseDir: base });
      const workspace = await provider.createWorkspace({ files: { "seed.txt": "seed" } });
      await symlink("seed.txt", path.join(workspace.rootDir, link));
      for (const pattern of ["**/*", link])
        await expect(
          provider.collectArtifacts(workspace, [pattern], {} as never, { rejectSymlinks: true }),
        ).rejects.toMatchObject({
          code: "invalid_workspace",
          message:
            "Cannot capture symbolic link 'x\\u000a\\u001b[2Jfake line' in a file-only workspace snapshot.",
        });
      await provider.destroyWorkspace(workspace);
    });

    it.each(["local", "container"])(
      "names a link that leaves the workspace on one line: %s provider",
      async (kind) => {
        const { managed, dir } = await sandbox(undefined, kind === "container");
        await symlink("/no\nsuch\u001b[2J", path.join(dir, "x\n\u001b[2Jfake line"));
        const { snapshotRef } = await managed.hibernate("names");
        expect(snapshotRef?.metadata).toMatchObject({
          fileCount: 1,
          leftOutCount: 1,
          leftOut: ["x\\u000a\\u001b[2Jfake line -> /no\\u000asuch\\u001b[2J"],
        });
        await managed.destroy("names");
      },
    );

    it("takes nothing from outside of the workspace through a link", async () => {
      const { root, managed, dir } = await sandbox();
      await writeFile(path.join(root, "secret.txt"), "the text outside");
      await symlink(path.join(root, "secret.txt"), path.join(dir, "out\nlink"));
      await managed.hibernate("names").catch(() => undefined);
      for (const name of await readdir(path.join(root, "artifacts"), { recursive: true })) {
        const kept = await readFile(path.join(root, "artifacts", name), "utf8").catch(
          () => "a folder",
        );
        expect(kept).not.toContain("the text outside");
      }
      await managed.destroy("names");
    });
  },
);
