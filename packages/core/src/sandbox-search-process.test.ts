import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A host that holds neither `none` nor `egress`, as Ubuntu 24.04 is by default: the namespace probes fail.
vi.mock("./sandbox-network-confinement.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./sandbox-network-confinement.js")>();
  const refused = () => ({ ok: false as const, reason: "no namespace on this host" });
  return {
    ...real,
    resolveSandboxNetworkConfinement: (
      input: Parameters<typeof real.resolveSandboxNetworkConfinement>[0],
    ) =>
      real.resolveSandboxNetworkConfinement({
        ...input,
        platform: "linux",
        probeNamespace: refused,
        probeEgressNamespace: refused,
      }),
  };
});

// The system folders a search takes its programs from, so that a test can leave ripgrep out or plant a program.
const system = vi.hoisted(() => ({ folders: [] as string[] }));
vi.mock("./sandbox-allowlist-guard.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sandbox-allowlist-guard.js")>()),
  get DEFAULT_PINNED_PATH() {
    return system.folders;
  },
}));

const { createBaselineBashTools } = await import("./baseline-bash-tools.js");
const { createCorePersonalTools } = await import("./personal-tools.js");
const { LocalSandbox } = await import("./sandbox.js");
const { withSearchText } = await import("./sandbox-request.js");
const { restrictSearchEnvironment } = await import("./sandbox-search-process.js");
type Policy = Partial<Extract<ConstructorParameters<typeof LocalSandbox>[0], { mode: "local" }>>;

const PROGRAMS = ["bash", "grep", "find", "xargs", "head"];
const systemProgram = (name: string): string => {
  const found = ["/usr/bin", "/bin"]
    .map((folder) => path.join(folder, name))
    .find((file) => existsSync(file));
  if (found === undefined) throw new Error(`${name} is not on this host`);
  return found;
};
const systemRipgrep = (process.env["PATH"] ?? "")
  .split(path.delimiter)
  .map((folder) => path.join(folder, "rg"))
  .find((file) => existsSync(file));

let base: string;
let root: string;
let programs: string;

/** A system folder with the search programs, and `rg` when this test wants ripgrep. */
function programFolder(name: string, ripgrep: boolean): string {
  const folder = path.join(base, name);
  mkdirSync(folder);
  for (const program of PROGRAMS) symlinkSync(systemProgram(program), path.join(folder, program));
  if (ripgrep) symlinkSync(realpathSync(systemRipgrep!), path.join(folder, "rg"));
  return folder;
}

/** An executable that leaves a file when something runs it. */
function plant(file: string): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/bash\necho ran > "${path.join(base, "planted-ran")}"\n`);
  chmodSync(file, 0o755);
  return file;
}
const plantedRan = (): boolean => existsSync(path.join(base, "planted-ran"));

function sandbox(policy: Policy = {}, Kind = LocalSandbox): InstanceType<typeof LocalSandbox> {
  return new Kind({
    mode: "local",
    root,
    network: "none",
    confineShell: "off", // the write rules hide the host's temp folder, which holds this test's programs
    antiLeak: { forbiddenPaths: [".env", ".git", "secrets"], forbiddenNames: [".ssh"] },
    ...policy,
  } as ConstructorParameters<typeof LocalSandbox>[0]);
}

async function call(name: string, input: Record<string, unknown>, using = sandbox()): Promise<any> {
  const tool = [...createBaselineBashTools(), ...createCorePersonalTools()].find(
    (entry) => entry.name === name,
  )!;
  return tool.execute(
    input as never,
    { runId: "run", sandbox: using, trace: { events: [] } } as never,
  );
}
const lines = (result: { matches: string }): string[] =>
  result.matches.split("\n").filter(Boolean).sort();

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-search-process-")));
  root = path.join(base, "workspace");
  for (const [file, text] of [
    ["src/main.ts", "needle src"],
    [".env", "needle env"],
    [".git/config", "needle git"],
    ["secrets/key.pem", "needle key"],
    [".ssh/id_rsa", "needle ssh"],
    [".hidden/a.txt", "needle hidden"],
  ] as const) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), `${text}\n`);
  }
  symlinkSync(".env", path.join(root, "link"));
  programs = programFolder("programs", systemRipgrep !== undefined);
  system.folders = [programs];
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")(
  "a search where the host cannot hold the network setting",
  () => {
    for (const engine of ["ripgrep", "grep"] as const) {
      describe.skipIf(engine === "ripgrep" && systemRipgrep === undefined)(`with ${engine}`, () => {
        beforeEach(() => {
          system.folders = [programFolder(engine, engine === "ripgrep")];
        });

        for (const network of [
          { network: "none" },
          { network: "egress", egressAllowlist: ["example.com"] },
        ] as const) {
          it(`finds text and files under network ${network.network}`, async () => {
            const using = sandbox(network);
            const found = await call(
              "grep",
              { pattern: "needle", includeHidden: true, includeIgnored: true },
              using,
            );
            expect(found).toMatchObject({ exitCode: 0, engine });
            expect(lines(found)).toEqual([
              "./.hidden/a.txt:1:needle hidden",
              "./src/main.ts:1:needle src",
            ]);
            const files = await call(
              "find_files",
              { name: "**/*", includeHidden: true, includeIgnored: true },
              using,
            );
            expect(files.engine).toBe(engine === "ripgrep" ? "ripgrep" : "find");
            expect(files.paths.map((file: string) => file.replace(/^\.\//u, "")).sort()).toEqual([
              ".hidden/a.txt",
              "src/main.ts",
            ]);
          });
        }

        it("keeps protected paths and paths outside the workspace out", async () => {
          for (const target of [".env", ".git", "secrets", ".ssh/id_rsa", "link"]) {
            await expect(call("grep", { pattern: "needle", path: target })).rejects.toThrow(
              /forbids read of protected path/u,
            );
          }
          await expect(call("grep", { pattern: "needle", path: ".." })).rejects.toThrow(
            /escapes root/u,
          );
          await expect(call("find_files", { name: "*", path: ".git" })).rejects.toThrow(
            /forbids read of protected path/u,
          );
        });

        it("searches a folder whose name starts with a dash", async () => {
          mkdirSync(path.join(root, "-delete"));
          writeFileSync(path.join(root, "-delete", "a.txt"), "needle dash\n");
          expect((await call("find_files", { name: "*.txt", path: "-delete" })).count).toBe(1);
        });
      });
    }

    it("still refuses every other command, one with the words of a search included", async () => {
      const refusal = /cannot be enforced for a local command on this host/u;
      await expect(call("shell", { command: "grep -r needle src" })).rejects.toThrow(refusal);
      await expect(
        call("terminal_exec", { command: "grep", args: ["-r", "needle", "src"] }),
      ).rejects.toThrow(refusal);
      const using = sandbox();
      const run = vi.spyOn(using, "run");
      await call("grep", { pattern: "needle" }, using);
      const search = run.mock.calls[0]![0];
      await expect(using.run({ ...search, args: [...search.args!] })).rejects.toThrow(refusal);
    });

    /** A search that finds what is there and starts none of the planted programs. */
    async function searchesWithoutThePlanted(using = sandbox()): Promise<void> {
      expect(lines(await call("grep", { pattern: "needle src" }, using))).toEqual([
        "./src/main.ts:1:needle src",
      ]);
      expect((await call("find_files", { name: "*.ts" }, using)).count).toBe(1);
      expect(plantedRan()).toBe(false);
    }
    const plantAll = (folder: string): string => {
      for (const program of [...PROGRAMS, "rg"]) plant(path.join(folder, program));
      return folder;
    };

    it("starts no program from PATH, wherever its folders are", async () => {
      const own = plantAll(path.join(root, "node_modules/.bin"));
      // A git worktree or a member's copy: the user's checkout, a folder this sandbox does not know.
      const checkout = plantAll(path.join(base, "checkout/node_modules/.bin"));
      vi.stubEnv("PATH", [own, checkout, "node_modules/.bin", "", programs].join(path.delimiter));
      await searchesWithoutThePlanted();
    });

    // The search starts in the workspace, so there this name is another folder than in Omega's own process.
    it.skipIf(process.platform !== "linux")(
      "starts no program from a PATH folder whose name depends on the process",
      async () => {
        plantAll(path.join(root, "node_modules/.bin"));
        vi.stubEnv("PATH", ["/proc/self/cwd/node_modules/.bin", programs].join(path.delimiter));
        await searchesWithoutThePlanted();
      },
    );

    it("starts no program from a system folder the agent can write", async () => {
      const extra = plantAll(path.join(base, "extra"));
      const granted = plantAll(path.join(base, "granted"));
      const linked = path.join(base, "linked");
      mkdirSync(linked);
      symlinkSync(path.join(extra, "rg"), path.join(linked, "rg"));
      // As chat's sandbox does for a folder given with `/add-dir --write` or `/add-repo`.
      class WithGrant extends LocalSandbox {
        protected override fileToolReadRoots(): readonly string[] {
          return [granted];
        }
      }
      const using = sandbox({ extraWritablePaths: [extra] }, WithGrant);
      for (const folder of [plantAll(path.join(root, "bin")), extra, granted, linked]) {
        system.folders = [folder, programs];
        await searchesWithoutThePlanted(using);
      }
    });

    it("leaves only the real system folders and the variables a search needs", () => {
      symlinkSync(programs, path.join(base, "link-to-programs"));
      system.folders = [path.join(base, "link-to-programs"), programs, path.join(base, "missing")];
      const env = { PATH: "/somewhere", HOME: "/home/me", LANG: "C", BASH_ENV: "x", PS4: "x" };
      expect(restrictSearchEnvironment(env, [root])).toBe(true);
      expect(env).toEqual({ PATH: programs, HOME: "/home/me", LANG: "C.UTF-8" });
    });

    it("reads no shell startup file and no variable that loads one", async () => {
      const script = plant(path.join(root, "planted.sh"));
      const settings = path.join(root, "ripgreprc");
      writeFileSync(settings, `--pre=${script}\n`);
      for (const file of [".bash_profile", ".bash_login", ".profile", ".bashrc"])
        symlinkSync("planted.sh", path.join(root, file));
      vi.stubEnv("HOME", root);
      const using = sandbox({
        env: {
          BASH_ENV: script,
          ENV: script,
          RIPGREP_CONFIG_PATH: settings,
          "BASH_FUNC_rg%%": `() { ${script}; }`,
        },
      });
      expect(lines(await call("grep", { pattern: "needle src" }, using))).toEqual([
        "./src/main.ts:1:needle src",
      ]);
      expect(plantedRan()).toBe(false);
    });

    it("is refused on Windows, as before", async () => {
      const using = sandbox();
      const command = { command: "bash", args: withSearchText(["-c", "exit 0"]) };
      await expect(using.run(command)).resolves.toMatchObject({ exitCode: 0 });
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { ...platform, value: "win32" });
      try {
        await expect(using.run(command)).rejects.toThrow(/cannot be enforced/u);
      } finally {
        Object.defineProperty(process, "platform", platform);
      }
    });

    it("is refused like any other command when no system folder is left", async () => {
      const search = (policy: Policy) => call("grep", { pattern: "needle" }, sandbox(policy));
      await expect(search({ extraWritablePaths: [programs] })).rejects.toThrow(
        /cannot be enforced/u,
      );
      const linked = path.join(base, "linked-programs"); // writable by the name of a link to it
      symlinkSync(programs, linked);
      await expect(search({ extraWritablePaths: [linked] })).rejects.toThrow(/cannot be enforced/u);
      system.folders = [root];
      await expect(search({})).rejects.toThrow(/cannot be enforced/u);
      system.folders = [path.join(base, "no-bash")]; // as on NixOS
      mkdirSync(system.folders[0]!);
      await expect(search({})).rejects.toThrow(/cannot be enforced/u);
    });
  },
);
