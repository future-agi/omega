import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createReadRootSandbox, type ReadRootSandboxOptions } from "./read-root-sandbox.js";
import { chatSandboxReceipt } from "./sandbox-policy.js";
import { formatPermissionsStatus } from "./status-formatters.js";

const made: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function place() {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-reach-")));
  made.push(base);
  const [ws, outside, home] = ["ws", "outside", "home"].map((name) => {
    const dir = path.join(base, name);
    mkdirSync(dir);
    return dir;
  }) as [string, string, string];
  const sandbox = (options: Partial<ReadRootSandboxOptions>) =>
    createReadRootSandbox({
      primaryRoot: ws,
      ...options,
      policyOptions: { env: { OMEGA_HOME: home }, ...options.policyOptions },
    });
  return { ws, outside, sandbox };
}

describe("file tools under full access", () => {
  it("reach what an unconfined shell reaches, in a container and with confinement turned off", async () => {
    for (const options of [
      { containerFullAccess: true },
      { fullAccess: true, policyOptions: { confineShell: "off" as const } },
    ]) {
      const { outside, sandbox } = place(),
        file = path.join(outside, "a.txt"),
        files = sandbox(options);
      await files.writeFile(file, "one");
      expect(readFileSync(file, "utf8")).toBe("one");
      expect(await files.readFile(file)).toBe("one");
      await files.moveFile(file, path.join(outside, "b.txt"));
      await files.deleteFile(path.join(outside, "b.txt"));
      expect(existsSync(path.join(outside, "b.txt"))).toBe(false);
    }
  });

  it("stay in the workspace in every other case", async () => {
    for (const options of [
      {},
      { fullAccess: true },
      { fullAccess: true, policyOptions: { confineShell: "auto" as const } },
      { policyOptions: { confineShell: "off" as const } },
      { containerFullAccess: true, policyOptions: { confineShell: "required" as const } },
    ]) {
      const { outside, sandbox } = place(),
        file = path.join(outside, "a.txt");
      await expect(sandbox(options).writeFile(file, "x")).rejects.toThrow(/escapes root/);
      expect(existsSync(file)).toBe(false);
    }
  });

  it("never open the workspace's .omega, directly or through a link outside it", async () => {
    const { ws, outside, sandbox } = place(),
      files = sandbox({ containerFullAccess: true });
    mkdirSync(path.join(ws, ".omega"));
    writeFileSync(path.join(ws, ".omega", "state.json"), "secret");
    symlinkSync(path.join(ws, ".omega"), path.join(outside, "link"));
    for (const target of [
      path.join(ws, ".omega", "state.json"),
      path.join(outside, "link", "state.json"),
    ]) {
      await expect(files.readFile(target)).rejects.toThrow(/protected path|escapes root/);
      await expect(files.writeFile(target, "x")).rejects.toThrow(/protected path|escapes root/);
    }
    expect(readFileSync(path.join(ws, ".omega", "state.json"), "utf8")).toBe("secret");
  });

  it("keep every protected path of the workspace closed when confinement is turned off", async () => {
    const { ws, outside, sandbox } = place(),
      files = sandbox({ fullAccess: true, policyOptions: { confineShell: "off" } });
    symlinkSync(ws, path.join(outside, "link"));
    // Main protects CHAT_FORBIDDEN_PATHS at the root and CHAT_FORBIDDEN_NAMES (".ssh") at any depth.
    for (const name of [
      ".env",
      "secrets/key",
      ".ssh/id",
      "pkg/.ssh/id",
      ".git/config",
      ".omega/state.json",
    ]) {
      mkdirSync(path.dirname(path.join(ws, name)), { recursive: true });
      writeFileSync(path.join(ws, name), "secret");
      for (const target of [name, path.join(ws, name), path.join(outside, "link", name)]) {
        await expect(files.readFile(target), target).rejects.toThrow(/protected path|escapes root/);
        await expect(files.writeFile(target, "x"), target).rejects.toThrow(
          /protected path|escapes root/,
        );
      }
    }
    writeFileSync(path.join(ws, "plain.txt"), "plain");
    expect(await files.readFile("plain.txt")).toBe("plain");
  });
});

const CONTAINER = { containerFullAccess: true };
const CONFINED_CONTAINER = { ...CONTAINER, policyOptions: { confineShell: "required" as const } };
const UNCONFINED = { fullAccess: true, policyOptions: { confineShell: "off" as const } };

/** Every way the file tools read, list, search, write, move and delete `file`, each of which has to be refused. */
async function expectClosed(files: ReturnType<typeof createReadRootSandbox>, file: string) {
  const before = readFileSync(file, "utf8");
  const refused = /protected path|escapes root/;
  await expect(files.readFile(file), file).rejects.toThrow(refused);
  await expect(files.readFileBytes(file), file).rejects.toThrow(refused);
  await expect(files.listFiles(path.dirname(file)), file).rejects.toThrow(refused);
  await expect(files.listEntries(path.dirname(file)), file).rejects.toThrow(refused);
  await expect(files.writeFile(file, "x"), file).rejects.toThrow(refused);
  await expect(files.moveFile(file, `${file}.moved`), file).rejects.toThrow(refused);
  await expect(files.copyFile(file, `${file}.copy`), file).rejects.toThrow(refused);
  await expect(files.deleteFile(file), file).rejects.toThrow(refused);
  expect(readFileSync(file, "utf8")).toBe(before);
}

/** A new folder below the scratch folder, under the name it was asked for and under its real one. */
function scratchFolders(): string[][] {
  return [...new Set(["/tmp", tmpdir()])].map((scratch) => {
    const base = mkdtempSync(path.join(scratch, "omega-reach-"));
    made.push(base);
    return [...new Set([base, realpathSync(base)])];
  });
}

describe("scratch folders and the Omega home", () => {
  it("keep .omega closed when the workspace itself lies in /tmp or the temp directory", async () => {
    for (const names of scratchFolders()) {
      mkdirSync(path.join(names[0]!, "ws", ".omega"), { recursive: true });
      writeFileSync(path.join(names[0]!, "ws", ".omega", "state.json"), "secret");
      writeFileSync(path.join(names[0]!, "scratch.txt"), "scratch");
      for (const options of [CONTAINER, CONFINED_CONTAINER]) {
        for (const root of names) {
          const files = createReadRootSandbox({ primaryRoot: path.join(root, "ws"), ...options });
          for (const asked of names)
            await expectClosed(files, path.join(asked, "ws", ".omega", "state.json"));
          expect(await files.readFile(path.join(names[0]!, "scratch.txt"))).toBe("scratch");
        }
      }
    }
  });

  it("leave a folder the operator added open, but not the workspace's protected paths in it", async () => {
    for (const names of scratchFolders()) {
      const base = names[0]!;
      const ws = path.join(base, "ws");
      mkdirSync(path.join(ws, ".omega"), { recursive: true });
      writeFileSync(path.join(ws, ".omega", "state.json"), "secret");
      writeFileSync(path.join(base, "notes.txt"), "notes");
      const files = createReadRootSandbox({
        primaryRoot: ws,
        ...CONFINED_CONTAINER,
        getExtraReadDirs: () => [base],
        getExtraWritableDirs: () => [base],
      });
      await expectClosed(files, path.join(ws, ".omega", "state.json"));
      expect(await files.readFile(path.join(base, "notes.txt"))).toBe("notes");
      await files.writeFile(path.join(base, "notes.txt"), "more");
      expect(readFileSync(path.join(base, "notes.txt"), "utf8")).toBe("more");
    }
    const { ws, sandbox } = place();
    mkdirSync(path.join(ws, "secrets"));
    writeFileSync(path.join(ws, "secrets", "key"), "allowed");
    const added = sandbox({ getExtraReadDirs: () => ["secrets"] });
    expect(await added.readFile("secrets/key")).toBe("allowed");
  });

  it("keep the Omega home closed around a workspace that lies inside it", async () => {
    for (const inProcess of [true, false]) {
      for (const names of scratchFolders()) {
        const base = names[0]!;
        const vault = path.join(base, "omega-home");
        const ws = path.join(vault, "work", "ws");
        mkdirSync(ws, { recursive: true });
        writeFileSync(path.join(vault, "auth.json"), "secret");
        writeFileSync(path.join(ws, "own.txt"), "own");
        if (inProcess) vi.stubEnv("OMEGA_HOME", vault);
        else vi.unstubAllEnvs();
        const env = inProcess ? {} : { env: { OMEGA_HOME: vault } };
        for (const options of [CONTAINER, CONFINED_CONTAINER, UNCONFINED]) {
          for (const added of [
            [],
            [base],
            ...names.map((name) => [path.join(name, "omega-home")]),
          ]) {
            const files = createReadRootSandbox({
              primaryRoot: ws,
              ...options,
              policyOptions: {
                ...("policyOptions" in options ? options.policyOptions : {}),
                ...env,
              },
              getExtraReadDirs: () => added,
              getExtraWritableDirs: () => added,
            });
            for (const root of names)
              await expectClosed(files, path.join(root, "omega-home", "auth.json"));
            await files.writeFile("own.txt", "changed");
            expect(await files.readFile("own.txt")).toBe("changed");
          }
        }
      }
    }
  });

  it("keep the Omega home closed when the operator adds that home itself, and open a folder added inside it", async () => {
    for (const names of scratchFolders()) {
      const vault = path.join(names[0]!, "vault");
      const ws = path.join(vault, "work", "ws");
      mkdirSync(ws, { recursive: true });
      mkdirSync(path.join(vault, "shared"));
      writeFileSync(path.join(vault, "auth.json"), "secret");
      writeFileSync(path.join(vault, "shared", "notes.txt"), "notes");
      symlinkSync(vault, path.join(names[0]!, "link"));
      const every: readonly Partial<ReadRootSandboxOptions>[] = [
        {},
        CONTAINER,
        CONFINED_CONTAINER,
        UNCONFINED,
      ];
      for (const options of every) {
        const adding = (dir: string) =>
          createReadRootSandbox({
            primaryRoot: ws,
            ...options,
            policyOptions: {
              ...options.policyOptions,
              env: { OMEGA_HOME: vault },
            },
            getExtraReadDirs: () => [dir],
            getExtraWritableDirs: () => [dir],
          });
        for (const name of names) {
          await expectClosed(
            adding(path.join(name, "vault")),
            path.join(name, "vault", "auth.json"),
          );
          await expectClosed(adding(path.join(name, "link")), path.join(name, "link", "auth.json"));
          const shared = path.join(name, "vault", "shared");
          const notes = path.join(shared, "notes.txt");
          await adding(shared).writeFile(notes, "more");
          expect(await adding(shared).readFile(notes)).toBe("more");
          await expectClosed(adding(shared), path.join(name, "vault", "auth.json"));
        }
      }
    }
  });

  it("keep an Omega home inside the workspace closed to reads and to search when it is added", async () => {
    const { ws } = place();
    const vault = path.join(ws, "vault");
    mkdirSync(vault);
    writeFileSync(path.join(vault, "auth.json"), "secret");
    vi.stubEnv("OMEGA_HOME", vault);
    const files = createReadRootSandbox({
      primaryRoot: ws,
      getExtraReadDirs: () => [vault],
    });
    await expect(files.readFile("vault/auth.json")).rejects.toThrow(/protected path/);
    const search = await files.searchProtection(".");
    expect(await search?.protectedPathOf(path.join(vault, "auth.json"))).toBeDefined();
  });

  it("are shown by the receipts as the running session's sandbox reports them", () => {
    const { ws, sandbox } = place();
    const root = path.parse(ws).root;
    const { fileTools } = sandbox(UNCONFINED).describeConfinement();
    expect(chatSandboxReceipt(ws, [], { fileTools }).enforcement.fileTools).toEqual(fileTools);
    expect(chatSandboxReceipt(ws).enforcement.fileTools.writableRoots).toEqual([ws]);
    const shown = (more: Partial<Parameters<typeof formatPermissionsStatus>[0]>) =>
      JSON.parse(
        formatPermissionsStatus({
          json: true,
          workspaceRoot: ws,
          preactionDeny: false,
          deniedCommands: [],
          forbiddenPaths: [],
          tools: [],
          mcpToolNames: new Set(),
          operator: { extraReadDirs: [], approvedCommands: 0 } as never,
          ...more,
        }),
      ).permissions.sandbox.writableRoot as string;
    expect(shown({ fileTools })).toBe(root);
    expect(shown({})).toBe(ws);
  });

  it("report how far the file tools reach", () => {
    const { ws, sandbox } = place();
    const root = path.parse(ws).root;
    const reach = (options: Partial<ReadRootSandboxOptions>) =>
      sandbox(options).describeConfinement();
    for (const options of [CONTAINER, UNCONFINED]) {
      expect(reach(options).fileTools.writableRoots).toEqual([ws, root]);
      expect(reach(options).fileTools.readRoots).toContain(root);
      expect(reach(options).summary).toContain("file tools: NOT confined to the workspace");
    }
    for (const options of [{}, { fullAccess: true }, CONFINED_CONTAINER]) {
      expect(reach(options).fileTools.writableRoots).toEqual([ws]);
      expect(reach(options).summary).toContain(`file tools: confined to ${ws}`);
    }
  });
});
