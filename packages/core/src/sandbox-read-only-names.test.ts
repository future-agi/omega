import { execFileSync } from "node:child_process";
import {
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
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSandbox, DockerSandbox, LocalSandbox } from "./sandbox.js";
import { registerRemoteSandboxProvider } from "./sandbox-remote.js";
import type { SandboxPolicy } from "./types.js";

const antiLeak = { forbiddenPaths: [".git"], forbiddenNames: [".ssh"], readOnlyNames: [".git"] };
let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-read-only-names-")));
  for (const folder of ["sub", "."]) {
    mkdirSync(path.join(root, folder, "src"), { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: path.join(root, folder) });
  }
  mkdirSync(path.join(root, "sub/.git/.ssh"));
  writeFileSync(path.join(root, "sub/.git/.ssh/id"), "MARK key\n");
  writeFileSync(path.join(root, "sub/a.txt"), "text\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const local = (): LocalSandbox => new LocalSandbox({ mode: "local", root, antiLeak });
const docker = (): DockerSandbox =>
  new DockerSandbox({
    mode: "docker",
    image: "unused:test",
    root,
    dockerExecutable: process.execPath,
    antiLeak,
  });
const bash = (line: string) => ({ command: "bash", args: ["-c", line] });

describe("antiLeak.readOnlyNames", () => {
  it("lets the file tools read, list and search such a folder, and refuses every write", async () => {
    const sandbox = local();
    expect(await sandbox.readFile("sub/.git/HEAD")).toBe("ref: refs/heads/main\n");
    expect((await sandbox.readFileBytes("sub/.git/HEAD")).length).toBeGreaterThan(0);
    expect(await sandbox.listFiles("sub/.git")).toContain("HEAD");
    const protection = (await sandbox.searchProtection("."))!;
    expect(protection.excludedNames).toEqual([".ssh"]);
    expect(await protection.protectedPathOf("sub/.git/HEAD")).toBeUndefined();
    expect(await protection.protectedPathOf(".git/HEAD")).toBe(".git");
    const refusal = "write of protected path: sub/.git";
    await expect(sandbox.writeFile("sub/.git/HEAD", "x")).rejects.toThrow(refusal);
    await expect(sandbox.writeFile("sub/.git/new", "x")).rejects.toThrow(refusal);
    await expect(sandbox.deleteFile("sub/.git/HEAD")).rejects.toThrow(refusal);
    await expect(sandbox.moveFile("sub/.git/HEAD", "HEAD")).rejects.toThrow(refusal);
    await expect(sandbox.moveFile("sub/a.txt", "sub/.git/a")).rejects.toThrow(refusal);
    await expect(sandbox.deleteDirectory("sub/.git", { recursive: true })).rejects.toThrow(refusal);
    expect(readFileSync(path.join(root, "sub/.git/HEAD"), "utf8")).toContain("refs/heads/main");
  });

  it("leaves what another entry protects as it is", async () => {
    const sandbox = local();
    await expect(sandbox.readFile(".git/HEAD")).rejects.toThrow("read of protected path: .git");
    await expect(sandbox.readFile("sub/.git/.ssh/id")).rejects.toThrow("protected path");
    for (const line of ["cat .git/HEAD", "cat sub/.git/.ssh/id", "cat sub/.git/HEAD .git/HEAD"])
      for (const each of [local(), docker()])
        expect((await each.inspectCommand(bash(line))).refusal, line).toContain("protected path");
  });

  it("judges a link by where it leads", async () => {
    symlinkSync("../.git", path.join(root, "src/.git"));
    symlinkSync("../../.git/HEAD", path.join(root, "sub/.git/top"));
    symlinkSync("sub/.git", path.join(root, "nested"));
    const sandbox = local();
    const refusal = async (line: string) => (await sandbox.inspectCommand(bash(line))).refusal;
    for (const file of ["src/.git/HEAD", "sub/.git/top"]) {
      await expect(sandbox.readFile(file), file).rejects.toThrow("read of protected path: .git");
      expect(await refusal(`cat ${file}`), file).toContain("protected path: .git");
    }
    expect(await refusal("cat sub/.git/to*")).toContain("protected path: .git");
    expect(await sandbox.readFile("nested/HEAD")).toContain("refs/heads/main");
    expect(await refusal("cat nested/HEAD")).toBeUndefined();
    await expect(sandbox.writeFile("nested/HEAD", "x")).rejects.toThrow("protected path: sub/.git");
    expect(await refusal("mv nested/HEAD x")).toContain("protected path: sub/.git");
  });

  it.each([
    "cat sub/.git/HEAD",
    "/bin/cat sub/.git/HEAD",
    "cat < sub/.git/HEAD",
    "cat sub/.git/HE*",
    "head -n 1 sub/.git/HEAD | cut -c 1-3",
    'x=$(cat sub/.git/HEAD); echo "$x"',
    "cd sub && cat a.txt && cat ../sub/.git/HEAD",
    "timeout 5 cat sub/.git/HEAD",
    "ls sub/.git",
    "ls -la sub/.git | head -n 3",
    "find sub/.git -name HEAD",
    "[ -f sub/.git/HEAD ] && echo yes",
    "[[ -f sub/.git/HEAD ]] && echo yes",
    "grep -r ref sub/.git/HEAD",
    "grep ref sub/.git/HEAD | cut -d: -f2",
    "sed -n 1p sub/.git/HEAD",
    "awk '{print $2}' sub/.git/HEAD",
    "git config -f sub/.git/config --list",
    "git --git-dir=sub/.git rev-parse --git-dir",
    "cp sub/.git/HEAD copy.txt",
    "cp -p sub/.git/HEAD copy.txt",
    "cp -rL sub/.git copy",
  ])("runs a command that only reads it, and asks nothing: %s", async (line) => {
    const inspection = await local().inspectCommand(bash(line));
    expect(inspection.refusal).toBeUndefined();
    expect(inspection.unresolved.filter((entry) => entry.path !== undefined)).toEqual([]);
    expect((await docker().inspectCommand(bash(line))).refusal).toBeUndefined();
    const result = await local().run(bash(line));
    expect(result.exitCode, result.stderr).toBe(0);
  });

  it("changes nothing for a word it does not read", async () => {
    const before = new LocalSandbox({
      mode: "local",
      root,
      antiLeak: { forbiddenPaths: [".git"], forbiddenNames: [".git", ".ssh"] },
    });
    for (const line of [
      "sed 'w sub/.git/HEAD' sub/a.txt",
      "echo sub/.git/HEAD",
      "git commit -m 'about sub/.git/HEAD'",
    ]) {
      const [now, then] = await Promise.all(
        [local(), before].map((each) => each.inspectCommand(bash(line))),
      );
      expect(now!.refusal?.split(". It may")[0], line).toBe(then!.refusal);
      expect(now!.unresolved, line).toEqual(then!.unresolved);
    }
  });

  it("does not start a command in such a folder", async () => {
    for (const cwd of ["sub/.git", ".git"])
      await expect(local().run({ ...bash("cat HEAD"), cwd }), cwd).rejects.toThrow(
        `protected path: ${cwd}`,
      );
  });

  it("runs a program that only reads it without a shell too", async () => {
    const read = await local().run({ command: "cat", args: ["sub/.git/HEAD"] });
    expect(read.stdout).toBe("ref: refs/heads/main\n");
    await expect(local().run({ command: "mv", args: ["sub/.git/HEAD", "HEAD"] })).rejects.toThrow(
      "protected path: sub/.git",
    );
  });

  it.each([
    "mv sub/.git/HEAD HEAD",
    "mv sub/.git moved",
    "sed -i s/main/x/ sub/.git/HEAD",
    "sed -n 'w out' sub/.git/HEAD",
    "awk '{print > \"sub/.git/HEAD\"}' sub/a.txt",
    "git config -f sub/.git/config user.name x",
    "git config --file=sub/.git/config --unset core.bare",
    "git --git-dir=sub/.git commit --allow-empty -m x",
    "git log --output=sub/.git/HEAD",
    "sed -e 'w out' sub/.git/HEAD",
    "find sub/.git -name HEAD -delete",
    "find sub/.git -name HEAD -exec truncate -s 0 {} +",
    "ls sub/.git/HEAD | xargs truncate -s 0",
    "grep -l ref sub/.git/HEAD | xargs truncate -s 0",
    "truncate -s 0 sub/.git/HEAD",
    "ln -s sub/.git other",
    "cp -s sub/.git/HEAD other",
    "cat sub/.git/HEAD; mv sub/.git/HEAD x",
    "for p in cat truncate; do $p sub/.git/HEAD; done",
    'cat() { truncate -s 0 "$1"; }; cat sub/.git/HEAD',
    "alias cat=truncate; cat sub/.git/HEAD",
    "cd sub/.git && mv HEAD x",
    "f=sub/.git/HEAD; mv $f x",
    "tar -cf x.tar sub/.git; rm -r sub/.git",
    "xargs rm < sub/a.txt sub/.git/HEAD",
    "cat 1<> sub/.git/HEAD",
  ])("refuses a command that changes it: %s", async (line) => {
    for (const each of [local(), docker()])
      expect((await each.inspectCommand(bash(line))).refusal).toContain("protected path: sub/.git");
  });

  it.each([
    "python3 -c \"print(open('sub/.git/HEAD').read())\"",
    "tar -cf x.tar sub/.git",
    "cd sub/.git && ls",
    "f=sub/.git/HEAD; cat $f",
    "cat sub/.git/HEAD; python3 -c \"print(open('sub/.git/HEAD').read())\"",
    "for p in sub/.git/HEAD; do cat $p; done",
    "sort sub/.git/HEAD",
    "sed -n -e 1p sub/.git/HEAD",
    "git --git-dir=sub/.git branch",
    "git --git-dir=sub/.git symbolic-ref HEAD",
    "git config -f sub/.git/config core.bare",
    "git clone -q sub/.git copy",
    "find sub/.git -name HEAD | xargs cat",
    "n=$(ls sub/.git | wc -l); echo $n",
    "cp -a sub/.git/HEAD copy.txt",
    "cp -d sub/.git/HEAD copy.txt",
    "cp -P sub/.git/HEAD copy.txt",
    "cp --archive sub/.git copy",
    "cp -r sub/.git copy",
    "cp -Rp sub/.git copy",
    "cp -f --recursive sub/.git copy",
  ])("reports a command that may read or change it, and runs it unasked: %s", async (line) => {
    for (const each of [local(), docker()]) {
      const inspection = await each.inspectCommand(bash(line));
      expect(inspection.refusal).toBeUndefined();
      expect(inspection.unresolved.map((entry) => entry.path)).toContain("sub/.git");
    }
    const result = await local().run(bash(line));
    expect(result.exitCode, result.stderr).toBe(0);
  });

  it("still refuses such a command for what another entry protects", async () => {
    for (const line of [
      "tar -cf x.tar .git",
      "tar -cf x.tar sub/.git .git",
      "tar -cf x.tar sub/.git/.ssh",
      "cd .git && ls",
      "f=.git/HEAD; cat $f",
      "python3 -c \"print(open('.git/HEAD').read(), 'sub/.git/HEAD')\"",
    ])
      expect((await local().inspectCommand(bash(line))).refusal, line).toContain("protected path");
  });

  it("does not let a question about a closed path open it for another command", async () => {
    mkdirSync(path.join(root, "sub/.ssh"));
    const { refusal, unresolved } = await local().inspectCommand(bash("ls sub/.ssh"));
    expect(refusal).toBeUndefined();
    expect(unresolved.map((entry) => entry.path)).toContain("sub/.ssh");
    for (const line of [
      "ls sub/.ssh; python3 -c \"print(*open('sub/.ssh/id'))\"",
      "ls sub/.ssh; sed -n 'w sub/.ssh/id' sub/a.txt",
    ])
      expect((await local().inspectCommand(bash(line))).refusal, line).toContain(
        "protected path: sub/.ssh",
      );
  });

  it("says that it may be read", async () => {
    const { refusal } = await local().inspectCommand(bash("mv sub/.git/HEAD HEAD"));
    expect(refusal).toContain("It may be read and not changed");
  });

  it.each([
    "echo x > sub/.git/HEAD",
    "touch sub/.git/x",
    "cp sub/a.txt sub/.git/HEAD",
    "tee sub/.git/HEAD",
  ])("reports a command that writes it, for a gate to ask: %s", async (line) => {
    const { unresolved } = await local().inspectCommand(bash(line));
    expect(unresolved.map((entry) => entry.path)).toContain("sub/.git");
  });

  it("is refused where the files are not the host's, and takes single names only", async () => {
    const unregister = registerRemoteSandboxProvider("read-only-names-remote", () => local());
    try {
      const names = { readOnlyNames: [".git"] };
      const policy = { mode: "remote", provider: "read-only-names-remote", antiLeak: names };
      expect(() => createSandbox(policy as SandboxPolicy)).toThrow("antiLeak.readOnlyNames");
    } finally {
      unregister();
    }
    const wrong = new LocalSandbox({
      mode: "local",
      root,
      antiLeak: { readOnlyNames: ["sub/.git"] },
    });
    await expect(wrong.writeFile("a", "x")).rejects.toThrow("antiLeak.readOnlyNames takes single");
  });
});
