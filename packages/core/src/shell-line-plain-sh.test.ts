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

/** RUN: a command that this sh runs and Bash does not. */
const RUNS_MORE = [
  "[[ x || RUN ]]",
  "if [[ a == b || RUN ]]; then echo hi; fi",
  "((1 || RUN ))",
  "((n++)) || ((1 || RUN ))",
  "echo &>x RUN",
  "echo hi &>>x RUN",
  "echo $[ 1 && RUN ]",
  "echo $'a\\'; RUN #'",
  "echo $'\\'' ; echo '; RUN #'",
  'x=$(echo &>x RUN); echo "$x"',
  'echo "`echo &>x RUN`"',
  'cat <<$"E"\n$E\nRUN\nE',
  "cat <<$'E'\n$E\nRUN\nE",
];
const AS_BEFORE = [
  "[[ -f a ]]",
  "[[ -f a && ! -f b ]] && echo there",
  "[ -f a ] || [[ $HOME ]]",
  "if [[ -f a && ( -f b || -f c ) ]]; then echo there; fi",
  "if [[ a == b || c == d ]]; then echo same; fi",
  "[[ a =~ ^(a|b)$ ]] && echo yes",
  "[[ abc =~ ^(a|b).*$ ]] && echo m",
  "echo $'it\\'s'; [[ $((1+2)) == a* ]] && echo yes",
  "(( 5 > 3 )) && echo big",
  "s=ok; s+=!; [ -f a ]",
  "cat a &>/dev/null",
  "ls &>log || echo no",
  "echo $[1+2]",
  "test -f a &>>log; ls",
  "cd sub &>/dev/null; [ -f a ]",
  "function f { echo a; }; f",
  "printf %s $'a\\n' | grep -q a",
  "printf %s $'\\033[1ma\\033[0m'",
  "echo $'it\\'s'",
  "cat <<$'E'\na\nE",
  "grep '[[:space:]]' a",
  "grep '&>' a | grep -c '(('",
];

describe("a line for an sh that is not Bash", () => {
  it.each(RUNS_MORE)("is refused when only that sh runs a denied program: %s", async (line) => {
    const { refusal } = await read("dash", line.replace("RUN", "shred a"));
    expect(refusal).toContain("denied by policy: shred");
    expect(refusal).toContain("run the line with bash");
    expect((await read("bash", line.replace("RUN", "shred a"))).refusal).toBeUndefined();
    if (dash) expect(await runsScript(line.replace("RUN", ". ./s.sh"))).toBe(true);
  });
  it.each(AS_BEFORE)("runs without a question when nothing in it is denied: %s", async (line) => {
    const { refusal, unresolved } = await read("dash", line);
    expect({ refusal, unresolved }).toEqual({ refusal: undefined, unresolved: [] });
  });
  it.each([
    "RUN\n[[ abc =~ ^(a|b).*$ ]] && echo m",
    "(( 1 || RUN ))\n[[ abc =~ ^(a|b).*$ ]] && echo m",
    "(( 1 || RUN ))\necho $'it\\'s'",
    "[[ abc =~ *(a|b) || RUN ]]",
    "cat <<$'E'\na\nE\n(( 1 || RUN ))\n$E\nRUN",
  ])("is refused for the lines before one that this sh cannot parse: %s", async (line) => {
    const { refusal } = await read("dash", line.replaceAll("RUN", "shred a"));
    expect(refusal).toContain("denied by policy: shred");
  });
  it
    .runIf(dash)
    .each([
      "[[ abc =~ ^(a|b).*$ ]] || RUN",
      "RUN; [[ abc =~ ^(a|b).*$ ]] && echo m",
      "RUN; echo $'it\\'s'",
      "if true\nthen RUN\necho $'it\\'s'; fi",
      "x=$(RUN; echo $'it\\'s')",
      "echo `RUN; echo $'it\\\\'s'`",
    ])("runs nothing of a line it cannot parse: %s", async (line) => {
    expect(await runsScript(line.replace("RUN", ". ./s.sh"))).toBe(false);
  });
  it("is refused for a closed file, whichever shell reaches it", async () => {
    for (const line of ["echo &>x cat .env", "[[ a > .env ]]", "(( 1 > .env ))"])
      expect((await read("dash", line)).refusal).toContain("protected path: .env");
    // Bash prints the first text and compares the second.
    for (const line of ["echo &>x cat .env", "[[ a > .env ]]"])
      expect((await read("bash", line)).refusal, line).toBeUndefined();
    expect((await read("bash", "(( 1 > .env ))")).refusal).toContain("protected path: .env");
  });
  it("is asked about when only that sh runs a program whose name is not known", async () => {
    const line = "read -r c <a; [[ x || $c b ]]";
    const details = (await read("dash", line)).unresolved.map(({ detail }) => detail).join();
    expect(details).toContain("decided only when the line runs, as an sh other than Bash");
    expect((await read("bash", line)).unresolved.map(({ detail }) => detail).join()).not.toContain(
      "other than Bash",
    );
  });
  it("is read so for `sh` too, unless sh is Bash here; for bash nothing changes", async () => {
    const { refusal } = await read("sh", "[[ a == b || shred a ]]");
    expect(refusal === undefined).toBe(await shIsBash("sh", "/usr/bin:/bin"));
    for (const line of ["[[ x || shred a ]]", "((1 || shred a ))", "echo $'a\\'; shred a #'"])
      expect(await read("bash", line)).toEqual({ unresolved: [] });
  });
  it.skipIf(process.platform === "win32")(
    "is not read so when the first `sh` on the PATH is Bash",
    async () => {
      await mkdir(path.join(root, "bin"));
      await symlink("/bin/bash", path.join(root, "bin", "sh"));
      const own = new LocalSandbox({
        mode: "local",
        root,
        inheritEnv: false,
        env: { HOME: root, PATH: `${path.join(root, "bin")}:/usr/bin:/bin` },
        commandDenylist: ["shred"],
      });
      for (const line of RUNS_MORE.slice(0, 5))
        expect(
          (
            await own.inspectCommand({
              command: "sh",
              args: ["-c", line.replace("RUN", "shred a")],
            })
          ).refusal,
        ).toBeUndefined();
    },
  );
  it("tells an allowlist the programs once, and nothing for a Bash test", async () => {
    const listed = new LocalSandbox({
      mode: "local",
      root,
      inheritEnv: false,
      env: { PATH: "/usr/bin:/bin" },
      commandAllowlist: ["dash", "echo"],
    });
    const refusal = async (line: string) =>
      (await listed.inspectCommand({ command: "dash", args: ["-c", line] })).refusal;
    expect(await refusal("[[ -f a ]] && echo hi &>/dev/null")).toBeUndefined();
    expect(await refusal("[[ x || cat a ]] && echo hi")).toBeDefined();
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
    expect(await shIsBash("sh", "/opt:/usr/bin:/bin", platform, links(files))).toBe(expected);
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
      }
    },
  );
  it("asks the disk nothing on Windows, where a name can be on another computer", async () => {
    const asked: string[] = [];
    const real = async (file: string) => (asked.push(file), "/bin/bash");
    for (const program of ["//server/share/sh", "sh", "C:/tools/sh"])
      expect(await shIsBash(program, "//server/share:/bin", "win32", real)).toBe(false);
    expect(asked).toEqual([]);
  });
  it("trusts no folder of the PATH that depends on where the command stands", async () => {
    const real = links({ "/bin/sh": "/bin/bash" });
    expect(await shIsBash("sh", "bin:/bin", "linux", real)).toBe(false);
    expect(await shIsBash("sh", ":/bin", "linux", real)).toBe(false);
    expect(await shIsBash("/bin/sh", "bin:/bin", "linux", real)).toBe(true);
    expect(await shIsBash("./sh", "/bin", "linux", real)).toBe(false);
  });
});
