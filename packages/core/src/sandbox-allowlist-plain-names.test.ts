import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LocalSandbox } from "./index.js";
import { onlyNamesFiles } from "./sandbox-allowlist-guard.js";

// Under commandAllowlist a line that names PATH or HOME behind a word such as `local` or `read` counts as a declaration.
// One plain command of a program that never runs what its words say declares nothing, wherever such a word stands in it.

describe("a plain command that only names files", () => {
  it.each([
    "ls /usr/local ${HOME}",
    "grep -rn read docs/PATH.md",
    "cp /usr/local/etc/a.conf ${HOME}/a.conf",
    "ls  -la ~/.local/share $HOME",
    "cat --read-only PATH",
  ])("%j is one, as a line and as argv", (line) => {
    expect(onlyNamesFiles(["bash", "-c", line])).toBe(true);
    expect(onlyNamesFiles(line.split(" ").filter((word) => word !== ""))).toBe(true);
  });

  it.each([
    "",
    "export PATH",
    "read PATH < /usr/local/a",
    "ls /usr/local; read PATH",
    "ls /usr/local\nread PATH",
    "ls /usr/local & read PATH",
    "ls $(read PATH)",
    "ls `read PATH`",
    "ls ${x:-read} PATH",
    "ls /usr/local 'PATH'",
    "ls /usr/local \\PATH",
    "ls\t/usr/local PATH",
    "ls {read,PATH}",
    "ls <(read PATH)",
    "x=1 read PATH",
    "command read PATH",
    "time ls /usr/local PATH",
    "for PATH in /usr/local/bin",
    "env --unset=HOME ls",
    "find . -name read -exec PATH",
    "sed s/x/read/ PATH",
    "./ls /usr/local PATH",
    "/usr/local/ls PATH",
  ])("%j is none", (line) => {
    expect(onlyNamesFiles(["bash", "-c", line])).toBe(false);
  });

  it("reads a word of argv with a blank or a quote in it as no name of a file", () => {
    expect(onlyNamesFiles(["ls", "read PATH"])).toBe(false);
    expect(onlyNamesFiles(["ls", "'read'", "PATH"])).toBe(false);
    expect(onlyNamesFiles(["bash", "-c", "ls read", "PATH"])).toBe(false);
    expect(onlyNamesFiles(["bash", "-l", "ls read"])).toBe(false);
    expect(onlyNamesFiles([])).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "runs in a sandbox with an allow list, and a line that declares PATH does not",
    async () => {
      const root = await mkdtemp(path.join(tmpdir(), "omega-plain-names-"));
      try {
        await mkdir(path.join(root, "docs"));
        await writeFile(path.join(root, "docs", "PATH.md"), "read\n");
        const sandbox = new LocalSandbox({
          mode: "local",
          root,
          commandAllowlist: ["sh", "grep", "read"],
        } as never);
        const run = (line: string) => sandbox.run({ command: "sh", args: ["-c", line] });
        expect((await run("grep -rn read docs/PATH.md")).stdout).toContain("read");
        await expect(run("grep -rn read docs/PATH.md; read PATH")).rejects.toThrow(
          "sets a variable",
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
