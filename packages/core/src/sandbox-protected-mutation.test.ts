import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalSandbox, SandboxProtectedPathMutationError } from "./index.js";

// A command that changes a protected path (as `git commit` changes a protected `.git` when the kernel
// does not confine the shell) has already run when the after-the-fact check sees it. The error says
// so, keeps the command's result, and says the change stays (known issue: "A protected .git reports
// a successful git commit as a failure").

// The path is built at run time, so the line check cannot see it; only the after-the-fact check can.
const WRITE_HEAD = "require('fs').writeFileSync(['.g', 'it'].join('') + '/HEAD', 'changed'); console.log('committed')";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-protected-mutation-"));
  await mkdir(path.join(root, ".git"));
  await writeFile(path.join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("a command that changed a protected path", () => {
  it("is reported as having run, with its result, and the change stays", async () => {
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "off", antiLeak: { forbiddenPaths: [".git"] } });
    const failure = await sandbox.run({ command: process.execPath, args: ["-e", WRITE_HEAD] }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SandboxProtectedPathMutationError);
    const error = failure as SandboxProtectedPathMutationError;
    expect(error.message).toBe(
      "Sandbox anti-leak policy detected command mutation of protected path: .git (the command ran and exited 0; its changes stay)"
    );
    expect(error.protectedPath).toBe(".git");
    expect(error.commandResult).toMatchObject({ exitCode: 0, stdout: "committed\n" });
    expect(await readFile(path.join(root, ".git", "HEAD"), "utf8")).toBe("changed");
  });

  it("ignores concurrent mutations inside commandMutationExemptPaths subdirectories and lockfiles", async () => {
    await mkdir(path.join(root, ".omega", "chat-sessions.v2"), { recursive: true });
    await writeFile(path.join(root, ".omega", "state.json"), "{\"ok\":true}\n");
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      confineShell: "off",
      antiLeak: {
        forbiddenPaths: [".omega"],
        commandMutationMetadataOnlyPaths: [".omega"],
        commandMutationExemptPaths: [
          ".omega/chat-sessions.json",
          ".omega/chat-sessions.json.lock",
          ".omega/chat-sessions.v2",
          ".omega/chat-sessions.v2.lock"
        ]
      }
    });

    // Mutating exempt session store lock/record files inside .omega must NOT throw.
    const exemptScript = [
      "const fs = require('fs');",
      "const dir = ['.o', 'mega'].join('');",
      "fs.writeFileSync(dir + '/chat-sessions.v2/index.json.lock', 'lock');",
      "fs.writeFileSync(dir + '/chat-sessions.json', '[]');",
      "console.log('ok');"
    ].join(" ");
    const res = await sandbox.run({ command: process.execPath, args: ["-e", exemptScript] });
    expect(res.exitCode).toBe(0);

    // Mutating non-exempt protected state.json MUST still be caught.
    const tamperScript = "const dir = ['.o', 'mega'].join(''); require('fs').writeFileSync(dir + '/state.json', JSON.stringify({ tampered: true }))";
    const failure = await sandbox.run({ command: process.execPath, args: ["-e", tamperScript] }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SandboxProtectedPathMutationError);
  });
});

describe("a protected path that is a link, or lies in a linked folder", () => {
  // The program reads what to do from a file, so its command line names no protected path.
  const CHANGE = `
const fs = require("node:fs");
const [way, name] = JSON.parse(fs.readFileSync("job.json", "utf8"));
if (way === "write") fs.writeFileSync(name, "changed");
if (way === "remove" || way === "replace") fs.rmSync(name);
if (way === "replace") fs.writeFileSync(name, "changed");
if (way === "rename") fs.renameSync(name, "moved");
if (way === "rename over") { fs.writeFileSync("other", "changed"); fs.renameSync("other", name); }
`;
  let away: string;
  beforeEach(async () => {
    away = await mkdtemp(path.join(tmpdir(), "omega-protected-away-"));
    await writeFile(path.join(root, "change.cjs"), CHANGE);
  });
  afterEach(async () => {
    await rm(away, { recursive: true, force: true });
  });

  const PLACES = {
    "a link to a file inside": async () => {
      await writeFile(path.join(root, "settings"), "secret");
      await symlink(path.join(root, "settings"), path.join(root, ".env"), "file");
      return ".env";
    },
    "a link to a file outside": async () => {
      await writeFile(path.join(away, "settings"), "secret");
      await symlink(path.join(away, "settings"), path.join(root, ".env"), "file");
      return ".env";
    },
    "a file in a linked folder": async () => {
      await writeFile(path.join(away, "key"), "secret");
      await symlink(away, path.join(root, "conf"), "junction");
      return "conf/key";
    }
  };
  const sandboxWith = (antiLeak: Record<string, readonly string[]>) =>
    new LocalSandbox({ mode: "local", root, confineShell: "off", antiLeak });
  const change = async (sandbox: LocalSandbox, way: string, name: string): Promise<unknown> => {
    await writeFile(path.join(root, "job.json"), JSON.stringify([way, name]));
    return sandbox.run({ command: process.execPath, args: ["change.cjs"] }).catch((error: unknown) => error);
  };

  for (const [place, make] of Object.entries(PLACES)) {
    it.each(["write", "remove", "replace", "rename", "rename over"])(`${place}: a command that changes it is reported (%s)`, async (way) => {
      const name = await make();
      const failure = await change(sandboxWith({ forbiddenPaths: [name] }), way, name);
      expect(failure).toBeInstanceOf(SandboxProtectedPathMutationError);
      expect((failure as SandboxProtectedPathMutationError).protectedPath).toBe(name);
    });

    it(`${place}: a command that names it is refused, and one that names something else runs`, async () => {
      const name = await make();
      const sandbox = sandboxWith({ forbiddenPaths: [name] });
      for (const args of [[name], [`./${name}`], [path.join(root, name)]]) {
        await expect(sandbox.run({ command: "cat", args }), args[0]).rejects.toThrow(`protected path: ${name}`);
      }
      await expect(sandbox.run({ command: process.execPath, args: ["-e", "console.log('ran')"] })).resolves.toMatchObject({ stdout: "ran\n" });
    });
  }

  it("a link to a file that is not there yet: a command that makes the file is reported", async () => {
    await symlink(path.join(away, "later"), path.join(root, ".env"), "file");
    const failure = await change(sandboxWith({ forbiddenPaths: [".env"] }), "write", ".env");
    expect(failure).toBeInstanceOf(SandboxProtectedPathMutationError);
    expect(await readFile(path.join(away, "later"), "utf8")).toBe("changed");
  });

  it("a linked folder: a file the policy leaves to other writers may change, the rest of the folder is reported", async () => {
    await symlink(away, path.join(root, "state"), "junction");
    const sandbox = sandboxWith({ forbiddenPaths: ["state"], commandMutationExemptPaths: ["state/lock"] });
    expect(await change(sandbox, "write", "state/lock")).toMatchObject({ exitCode: 0 });
    expect(await change(sandbox, "write", "state/other")).toBeInstanceOf(SandboxProtectedPathMutationError);
  });

  it("a link in a protected folder is protected as the folder is", async () => {
    await writeFile(path.join(away, "key"), "secret");
    await mkdir(path.join(root, "safe"));
    await symlink(path.join(away, "key"), path.join(root, "safe", "key"), "file");
    const sandbox = sandboxWith({ forbiddenPaths: ["safe"] });
    await expect(sandbox.run({ command: "cat", args: ["safe/key"] })).rejects.toThrow("protected path: safe");
    expect(await change(sandbox, "write", "safe/key")).toBeInstanceOf(SandboxProtectedPathMutationError);
  });

  it("a folder that holds a protected link is neither deleted nor moved", async () => {
    await writeFile(path.join(away, "key"), "secret");
    await mkdir(path.join(root, "conf"));
    await symlink(path.join(away, "key"), path.join(root, "conf", "key"), "file");
    const sandbox = sandboxWith({ forbiddenPaths: ["conf/key"] });
    await expect(sandbox.deleteDirectory("conf", { recursive: true })).rejects.toThrow("protected path: conf/key");
    await expect(sandbox.moveFile("conf", "moved")).rejects.toThrow("protected path: conf/key");
    expect((await lstat(path.join(root, "conf", "key"))).isSymbolicLink()).toBe(true);
  });

  it("a link that stays inside and is not protected can be read and changed", async () => {
    await writeFile(path.join(root, "settings"), "plain");
    await symlink(path.join(root, "settings"), path.join(root, "current"), "file");
    const sandbox = sandboxWith({ forbiddenPaths: [".env"], readOnlyPaths: ["conf"] });
    expect(await sandbox.run({ command: "cat", args: ["current"] })).toMatchObject({ exitCode: 0, stdout: "plain" });
    expect(await change(sandbox, "write", "current")).toMatchObject({ exitCode: 0 });
    expect(await readFile(path.join(root, "settings"), "utf8")).toBe("changed");
  });

  it("a read-only link to a file outside is put back when a command removed it", async () => {
    const name = await PLACES["a link to a file outside"]();
    const failure = await change(sandboxWith({ readOnlyPaths: [name] }), "remove", name);
    expect((failure as Error).message).toContain("reverted to its contents before the command");
    expect((await lstat(path.join(root, name))).isSymbolicLink()).toBe(true);
    expect(await readFile(path.join(away, "settings"), "utf8")).toBe("secret");
  });
});
