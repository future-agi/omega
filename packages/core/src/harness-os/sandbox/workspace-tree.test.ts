/**
 * Filling a workspace from a snapshot that somebody else made, or while its folders are replaced by links: nothing is
 * written, and no right is changed, outside the workspace.
 */
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createArtifactFs, type ArtifactFS } from "../../harness-os-artifact-fs.js";
import { createContainerSandboxProvider } from "../../harness-os-sandbox-docker.js";
import {
  createLocalSandboxProvider,
  type SandboxProvider,
  type SandboxWorkspaceSpec,
  type SandboxWorkspaceTree,
} from "../../harness-os-sandbox.js";
import {
  cleanFixture,
  fixture,
  type PreparationFixture,
} from "../sandbox-docker/removal-preparation.fixture.js";
import { SandboxError } from "./errors.js";
import { seedWorkspace, type SeedWorkspaceOptions } from "./workspace-tree.js";

let base: string;
let outside: string;
let runtime: PreparationFixture;

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), "omega-workspace-tree-")));
  outside = path.join(base, "outside");
  await mkdir(outside, { mode: 0o700 });
  await writeFile(path.join(outside, "victim"), "OUTSIDE", { mode: 0o600 });
  await mkdir(path.join(base, "ws"));
  runtime = fixture();
});
afterEach(async () => {
  await expectOutsideUntouched();
  cleanFixture(runtime);
  await rm(base, { recursive: true, force: true });
});

async function expectOutsideUntouched(): Promise<void> {
  expect(await readdir(outside)).toEqual(["victim"]);
  expect(await readFile(path.join(outside, "victim"), "utf8")).toBe("OUTSIDE");
  expect((await stat(outside)).mode & 0o777).toBe(0o700);
  expect((await stat(path.join(outside, "victim"))).mode & 0o777).toBe(0o600);
}

const seed = (
  files: Record<string, string>,
  options: Omit<SeedWorkspaceOptions, "refuse" | "linkPlace"> = {},
) =>
  seedWorkspace(path.join(base, "ws"), files, {
    ...options,
    linkPlace: { roots: [path.join(base, "ws")], imageInterpreters: false },
    refuse: (code, message) => new SandboxError(code, message),
  });

const providerOf = (kind: "local" | "container"): SandboxProvider =>
  kind === "local"
    ? createLocalSandboxProvider({ baseDir: path.join(base, "local") })
    : createContainerSandboxProvider({ baseDir: runtime.baseDir, binaryPath: runtime.runtime });

describe.skipIf(process.platform === "win32").each(["local", "container"] as const)(
  "a hostile workspace spec: %s provider",
  (kind) => {
    it.each<[string, SandboxWorkspaceSpec, string]>([
      ["a file name that leaves", { files: { "a/../../x": "x" } }, "path_escape"],
      ["an absolute file name", { files: { "/tmp/omega-escape": "x" } }, "path_escape"],
      [
        "a folder name that leaves",
        { directoryModes: { "a/../../outside": 0o777 } },
        "path_escape",
      ],
      ["an absolute folder name", { directoryModes: { "/": 0o777 } }, "path_escape"],
      [
        "the workspace itself as a folder",
        { directoryModes: { "a/..": 0o777 } },
        "invalid_workspace",
      ],
      [
        "a set-id file",
        { files: { "x.sh": "x" }, fileModes: { "x.sh": 0o4755 } },
        "invalid_workspace",
      ],
      ["a set-id folder", { directoryModes: { a: 0o2777 } }, "invalid_workspace"],
      [
        "a folder in place of a file",
        { files: { a: "x" }, directoryModes: { a: 0o700 } },
        "invalid_workspace",
      ],
      [
        "a folder below a file",
        { files: { a: "x" }, directoryModes: { "a/b": 0o700 } },
        "invalid_workspace",
      ],
      [
        "a link and a file below it",
        { files: { "a/x": "x" }, links: { a: "b" } },
        "invalid_workspace",
      ],
      [
        "a link and a folder below it",
        { directoryModes: { "a/x": 0o700 }, links: { a: "b" } },
        "invalid_workspace",
      ],
      ["a link and a link below it", { links: { a: "b", "a/x": "y" } }, "invalid_workspace"],
      ["a link in place of a file", { files: { a: "x" }, links: { a: "b" } }, "invalid_workspace"],
      [
        "a link in place of a folder",
        { directoryModes: { a: 0o700 }, links: { a: "b" } },
        "invalid_workspace",
      ],
      [
        "the same, by another spelling",
        { files: { a: "x" }, links: { "b/../a": "c" } },
        "invalid_workspace",
      ],
      ["a link name that leaves", { links: { "a/../../x": "y" } }, "path_escape"],
      ["an absolute link name", { links: { "/tmp/omega-escape": "y" } }, "path_escape"],
      ["a link to an absolute path", { links: { a: "/etc/passwd" } }, "path_escape"],
      ["a link above the workspace", { links: { "b/a": "../../x" } }, "path_escape"],
      ["a link out through another link", { links: { a: "b/x", b: ".." } }, "path_escape"],
      ["a time for something that is not made", { modifiedTimes: { a: 0 } }, "invalid_workspace"],
      [
        "a time that is not one",
        { files: { a: "x" }, modifiedTimes: { a: Number.NaN } },
        "invalid_workspace",
      ],
    ])(
      "refuses %s before it writes anything, and leaves no workspace",
      async (_label, spec, code) => {
        const provider = providerOf(kind);
        await expect(provider.createWorkspace(spec)).rejects.toMatchObject({ code });
        const left = await readdir(kind === "local" ? path.join(base, "local") : runtime.baseDir);
        expect(left.filter((name) => !name.startsWith("."))).toEqual([]);
      },
    );
  },
);

describe.skipIf(process.platform === "win32")(
  "links planted in the workspace while it is filled",
  () => {
    it("does not write a file, make a folder or change a right through a link to a folder", async () => {
      await symlink(outside, path.join(base, "ws", "out"));
      await expect(seed({ "out/x": "PWNED" })).rejects.toThrow();
      await expect(seed({ "out/new/x": "PWNED" })).rejects.toThrow();
      await expect(seed({}, { directoryModes: { out: 0o777 } })).rejects.toThrow();
      await expect(seed({}, { directoryModes: { "out/new": 0o777 } })).rejects.toThrow();
    });

    it("does not write or change a right through a link to a file", async () => {
      await symlink(path.join(outside, "victim"), path.join(base, "ws", "y"));
      await expect(seed({ y: "PWNED" }, { fileModes: { y: 0o777 } })).rejects.toThrow();
    });

    it("does not replace what is in the place of a link, and does not follow it", async () => {
      await symlink(outside, path.join(base, "ws", "a"));
      await expect(seed({}, { links: { a: "b" } })).rejects.toMatchObject({ code: "EEXIST" });
      await expect(seed({}, { links: { "a/planted": "b" } })).rejects.toThrow();
    });

    it.each<[string, Omit<SeedWorkspaceOptions, "refuse" | "linkPlace">]>([
      ["makes no link", { links: { "a/planted": "b" } }],
      ["changes no right and no date", { directoryModes: { a: 0o777 }, modifiedTimes: { a: 0 } }],
      ["changes no right below it", { directoryModes: { "a/below": 0o777 } }],
    ])(
      "%s through a folder that is replaced by a link after the files are written",
      async (_label, options) => {
        const ws = path.join(base, "ws");
        await expect(
          seed(
            { "a/one": "1", "b/last": "2" },
            {
              ...options,
              afterFile: async (index) => {
                if (index !== 1) return;
                await rename(path.join(ws, "a"), path.join(ws, "moved"));
                await symlink(outside, path.join(ws, "a"));
              },
            },
          ),
        ).rejects.toThrow();
      },
    );

    it("does not follow a folder that is replaced by a link between two files", async () => {
      const ws = path.join(base, "ws");
      const swap = async (index: number): Promise<void> => {
        if (index !== 0) return;
        await rename(path.join(ws, "a"), path.join(ws, "moved"));
        await symlink(outside, path.join(ws, "a"));
      };
      // The open folder is still the workspace's own one: the second file and the right go there, whatever its name is now.
      await seed({ "a/one": "1", "a/two": "2" }, { directoryModes: { a: 0o755 }, afterFile: swap });
      expect(await readdir(path.join(ws, "moved"))).toEqual(["one", "two"]);
      // Opened again by name after another folder, it is refused.
      await rm(path.join(ws, "a"));
      await rm(path.join(ws, "moved"), { recursive: true });
      await expect(
        seed({ "a/one": "1", "b/x": "x", "a/two": "2" }, { afterFile: swap }),
      ).rejects.toThrow();
    });
  },
);

describe.skipIf(process.platform === "win32").each(["local", "container"] as const)(
  "reading a workspace that changes: %s provider",
  (kind) => {
    it("does not read a folder that is replaced by a link after the walk", async () => {
      const provider = providerOf(kind);
      const workspace = await provider.createWorkspace({
        files: { "a.txt": "a", "sub/victim": "inside" },
      });
      await writeFile(path.join(outside, "victim"), "OUTSIDE");
      const inner = createArtifactFs({ root: path.join(base, "artifacts") });
      const stored: string[] = [];
      const store = new Proxy(inner, {
        get(target, key, receiver) {
          if (key !== "put") return Reflect.get(target, key, receiver) as unknown;
          return async (bytes: Uint8Array, meta: Parameters<ArtifactFS["put"]>[1]) => {
            stored.push(Buffer.from(bytes).toString("utf8"));
            await rm(path.join(workspace.rootDir, "sub"), { recursive: true, force: true });
            await symlink(outside, path.join(workspace.rootDir, "sub"));
            return target.put(bytes, meta);
          };
        },
      });
      await provider
        .collectArtifacts(workspace, ["a.txt", "sub/victim"], store)
        .catch(() => undefined);
      expect(stored).toEqual(["a"]);
      await provider.destroyWorkspace(workspace);
    });

    it("tells the folders of the workspace and not what a link leads to", async () => {
      const provider = providerOf(kind);
      const workspace = await provider.createWorkspace({
        files: { "a/b/file.txt": "x" },
        directoryModes: { empty: 0o711 },
      });
      await mkdir(path.join(outside, "secret-name"));
      await symlink(outside, path.join(workspace.rootDir, "link"));
      let tree: SandboxWorkspaceTree | undefined;
      const refs = await provider.collectArtifacts(
        workspace,
        ["**/*"],
        createArtifactFs({ root: path.join(base, "artifacts") }),
        {
          onWorkspaceTree: (found) => {
            tree = found;
          },
        },
      );
      expect(refs.map((ref) => ref.metadata?.["relativePath"])).toEqual(["a/b/file.txt"]);
      expect(Object.keys(tree!.directoryModes).sort()).toEqual(["a", "a/b", "empty"]);
      expect(tree!.directoryModes["empty"]).toBe(0o711);
      await rm(path.join(outside, "secret-name"), { recursive: true });
      await provider.destroyWorkspace(workspace);
    });
  },
);

describe.skipIf(process.platform === "win32")("while a workspace is filled", () => {
  const modeOf = async (name: string): Promise<number> =>
    (await stat(path.join(base, "ws", name))).mode & 0o777;

  it("makes a file and a folder private before their own rights are set", async () => {
    // Not something to write: the file stays as it was made.
    const files = { "folder/secret": 1 as unknown as string };
    const rights = { fileModes: { "folder/secret": 0o600 }, directoryModes: { folder: 0o700 } };
    await expect(seed(files, rights)).rejects.toMatchObject({ code: "ERR_INVALID_ARG_TYPE" });
    expect([await modeOf("folder"), await modeOf("folder/secret")]).toEqual([0o700, 0o600]);
  });
});
