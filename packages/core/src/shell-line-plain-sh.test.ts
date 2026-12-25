import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import { shIsBash } from "./shell-line-guard.js";

// `sh` is dash on Debian and Ubuntu. It does not know `[[`, `((`, `&>` or `$'…'`, and runs what stands after them.
const roots: string[] = [];
let root = "";
let sandbox: LocalSandbox;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-plain-sh-"));
  roots.push(root);
  await mkdir(path.join(root, "sub"));
  for (const folder of ["", "sub"])
    await writeFile(path.join(root, folder, "s.sh"), 'echo ran >> "$MARK"\n');
  await writeFile(path.join(root, "a"), "x\n");
  await writeFile(path.join(root, ".env"), "PLAIN=1\n");
  sandbox = new LocalSandbox({
    mode: "local",
    root,
    inheritEnv: false,
    env: { HOME: root, PATH: "/usr/bin:/bin" },
    commandDenylist: ["shred"],
    antiLeak: { forbiddenPaths: [".env"] },
  });
});
afterAll(async () => {
  for (const each of roots) await rm(each, { recursive: true, force: true });
});
const read = (command: string, line: string) =>
  sandbox.inspectCommand({ command, args: ["-c", line] });
/** Whether dash runs `s.sh` for this line. */
async function runsScript(line: string): Promise<boolean> {
  const mark = path.join(root, "mark");
  spawnSync("dash", ["-c", `${line}\nwait`], {
    cwd: root,
    env: { PATH: "/usr/bin:/bin", MARK: mark },
    input: "",
    timeout: 10_000,
  });
  return existsSync(mark) && (await readFile(mark, "utf8")).includes("ran");
}
const dash = ["/bin/dash", "/usr/bin/dash"].some((file) => existsSync(file));

const RUNS_MORE = [
  "[[ x || . ./s.sh ]]",
  "if [[ a == b || . ./s.sh ]]; then echo hi; fi",
  "((1 || . ./s.sh ))",
  "((n++)) || ((1 || . ./s.sh ))",
  "echo &>x . ./s.sh",
  "echo hi &>>x . ./s.sh",
  "echo $[ 1 && . ./s.sh ]",
  "echo $'a\\'; . ./s.sh #'",
  "echo $'\\'' ; echo '; . ./s.sh #'",
  'x=$(echo &>x . ./s.sh); echo "$x"',
  'echo "`echo &>x . ./s.sh`"',
  'cat <<$"E"\n$E\n. ./s.sh\nE',
  "c=.; c=echo &>/dev/null; $c ./s.sh",
  "echo $'a\\'; sh ./s.sh #'",
  "c=.; c+=x; $c ./s.sh",
];
const SAME = [
  "[[ -f a ]]",
  "[[ -f a && ! -f b ]] && echo there",
  "[ -f a ] || [[ $HOME ]]",
  "if [[ -f a && ( -f b || -f c ) ]]; then echo there; fi",
  "s=ok; s+=!; [ -f a ]",
  "cat a &>/dev/null",
  "echo $[1+2]",
  "test -f a &>>log; ls",
  "cd sub &>/dev/null; [ -f a ]",
  "printf %s $'a\\n' | grep -q a",
  "grep '[[:space:]]' a",
  "grep '&>' a | grep -c '(('",
];

describe("a line for an sh that is not Bash", () => {
  it.each(RUNS_MORE)("is asked about when that sh runs more than Bash: %s", async (line) => {
    expect((await read("dash", line)).unresolved.map(({ factor }) => factor)).toContain(
      "unresolvable_shell_construct",
    );
    if (dash) expect(await runsScript(line)).toBe(true);
  });
  it.each(SAME)("is not asked about when both run the same: %s", async (line) => {
    const { refusal, unresolved } = await read("dash", line);
    expect({ refusal, unresolved }).toEqual({ refusal: undefined, unresolved: [] });
  });
  it("is refused for a denied program or a closed file that only that sh reaches", async () => {
    expect((await read("dash", "[[ x || shred a ]]")).refusal).toContain("denied by policy: shred");
    expect((await read("dash", "echo &>x cat .env")).refusal).toContain("protected path: .env");
    expect((await read("dash", "[[ a > .env ]]")).refusal).toContain("protected path: .env");
  });
  it("is asked about when that sh runs a command once more than Bash", async () => {
    for (const line of ["cat a; [[ x || cat a ]]", "cat a; echo $'a\\'; cat b #'"]) {
      expect((await read("dash", line)).unresolved.map(({ detail }) => detail).join()).toContain(
        "an sh other than Bash runs",
      );
    }
  });
  it("is asked about for `sh` too, unless sh is Bash here; for bash nothing changes", async () => {
    const asks = (await read("sh", "[[ a == b || . ./s.sh ]]")).unresolved.length > 0;
    expect(asks).toBe(!(await shIsBash("sh", "/usr/bin:/bin")));
    for (const line of ["[[ x || . ./s.sh ]]", "((1 || . ./s.sh ))", "echo $'a\\'; . ./s.sh #'"])
      expect((await read("bash", line)).unresolved).toEqual([]);
  });
  it("tells an allowlist the programs once, and nothing for a Bash test", async () => {
    const listed = new LocalSandbox({
      mode: "local",
      root,
      inheritEnv: false,
      env: { PATH: process.platform === "win32" ? "C:\\Windows\\System32" : "/usr/bin:/bin" },
      commandAllowlist: ["dash", "echo"],
    });
    expect(
      (
        await listed.inspectCommand({
          command: "dash",
          args: ["-c", "[[ -f a ]] && echo hi &>/dev/null"],
        })
      ).refusal,
    ).toBeUndefined();
    expect(
      (
        await listed.inspectCommand({
          command: "dash",
          args: ["-c", "[[ x || cat a ]] && echo hi"],
        })
      ).refusal,
    ).toBeDefined();
  });
});

describe("which shell sh is", () => {
  const links = (files: Record<string, string>) => async (file: string) => {
    const target = files[file];
    if (target === undefined) throw new Error("no such file");
    return target;
  };
  it.each([
    ["linux", { "/usr/bin/sh": "/usr/bin/dash" }, false],
    ["linux", { "/usr/bin/sh": "/usr/bin/bash" }, true],
    ["linux", { "/opt/sh": "/bin/busybox", "/usr/bin/sh": "/usr/bin/bash" }, false],
    ["darwin", { "/bin/sh": "/bin/sh", "/private/var/select/sh": "/bin/bash" }, true],
    ["darwin", { "/bin/sh": "/bin/sh", "/private/var/select/sh": "/bin/dash" }, false],
    ["darwin", { "/bin/sh": "/bin/sh" }, false],
    ["linux", {}, false],
  ])("%s %j: Bash: %s", async (platform, files, expected) => {
    const searched = ["/opt", "/usr/bin", "/bin"].join(path.delimiter);
    expect(await shIsBash("sh", searched, platform, links(files))).toBe(expected);
  });
  it.skipIf(process.platform === "win32")(
    "passes over a folder and a file that cannot be executed, as the shell does",
    async () => {
      const here = await shIsBash("sh", "/usr/bin:/bin");
      await writeFile(path.join(root, "bash"), "", { mode: 0o644 });
      await mkdir(path.join(root, "sub", "bash"));
      for (const target of [path.join(root, "bash"), path.join(root, "sub", "bash")]) {
        const folder = await mkdtemp(path.join(root, "bin-"));
        await symlink(target, path.join(folder, "sh"));
        expect(await shIsBash("sh", `${folder}:/usr/bin:/bin`)).toBe(here);
        expect(await shIsBash(path.join(folder, "sh"), "/usr/bin:/bin")).toBe(false);
      }
    },
  );
  it("trusts no folder of the PATH that depends on where the command stands", async () => {
    const real = links({ "/bin/sh": "/bin/bash" });
    expect(await shIsBash("sh", ["bin", "/bin"].join(path.delimiter), "linux", real)).toBe(false);
    expect(await shIsBash("sh", ":/bin", "linux", real)).toBe(false);
    expect(await shIsBash("/bin/sh", "bin:/bin", "linux", real)).toBe(true);
    expect(await shIsBash("./sh", "/bin", "linux", real)).toBe(false);
  });
});
