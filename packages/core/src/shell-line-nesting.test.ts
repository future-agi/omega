import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import { guardShellCommand, type ShellLineVerdict } from "./shell-line-guard.js";
import { lexShellLine } from "./shell-line-lexer.js";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-nesting-")));
  mkdirSync(path.join(root, "keys"));
  writeFileSync(path.join(root, "keys", "k"), "1\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function check(line: string, shell = "bash"): Promise<ShellLineVerdict> {
  const file = path.join(root, "keys", "k");
  return guardShellCommand([shell, "-c", line], {
    root,
    cwd: root,
    env: { PATH: "/usr/bin:/bin" },
    denylist: ["tool"],
    deniedProgram: (program) => program === "tool",
    protectedPathOf: async (candidate) => (candidate === file ? "keys/k" : undefined),
    protectedTargets: [{ path: file, matched: "keys/k" }],
  });
}

const nested = (open: string, close: string, levels: number): string =>
  `${open.repeat(levels)}1${close.repeat(levels)}`;
const WAYS: ReadonlyArray<readonly [string, string, string]> = [
  ["$(…)", "$(echo ", ")"],
  ["<(…)", "<(cat ", ")"],
  ["${…}", "${x:-", "}"],
  ["$(…) in a ${…}", "${x:-$(echo ", ")}"],
  ["$[…]", "$[1+", "]"],
  ["$(…) in quotes", '"$(echo ', ')"'],
];

describe("a line with one part in another", () => {
  it.each(WAYS)("is read to its end, eight levels deep: %s", async (_name, open, close) => {
    const part = `: ${nested(open, close, open.startsWith("${x:-$(") ? 4 : 8)}`; // both parts count
    expect((await check(`${part}; tool`)).denied?.program).toBe("tool");
    expect((await check(`${part}; cat ke*/k`)).protectedPath?.matched).toBe("keys/k");
    expect((await check(`${part}; ls`)).unfinished).toBeUndefined();
  });

  it.each(WAYS)("is not taken for read when it goes deeper: %s", async (_name, open, close) => {
    for (const levels of [17, 40])
      for (const rest of ["tool", "cat ke*/k", "ls"]) {
        const found = await check(`: ${nested(open, close, levels)}; ${rest}`);
        expect(found.unfinished).toContain("nested too deeply");
        expect(found.unfinished).toContain("Save it as a script file");
        expect(found.unresolved[0]?.factor).toBe("unresolvable_shell_construct");
      }
  });

  it("counts for the line that holds it: a here-document, a list, a line of another shell", async () => {
    const deep = nested("$(echo ", ")", 17);
    for (const line of [`cat <<E\n${deep}\nE\nls`, `a=(${deep}); ls`, `sh -c ': ${deep}'; ls`])
      expect((await check(line)).unfinished).toContain("nested too deeply");
  });

  it("still names what stands before the deep part", async () => {
    const deep = `: ${nested("$(echo ", ")", 17)}`;
    expect((await check(`tool; ${deep}`)).denied?.program).toBe("tool");
    expect((await check(`cat keys/k; ${deep}`)).protectedPath?.matched).toBe("keys/k");
  });

  it("takes any number of brackets and sums, which need no level of their own", async () => {
    for (const [open, close] of [
      ["( ", " )"],
      ["{ ", "; }"],
    ] as const) {
      const line = `${open.repeat(40)}true${close.repeat(40)}`;
      expect((await check(`${line}; tool`)).denied?.program).toBe("tool");
      expect((await check(`${line}; ls`)).unfinished).toBeUndefined();
    }
  });

  it("is refused by a sandbox that has rules and asks nobody, and runs in one without rules", async () => {
    const run = { command: "bash", args: ["-c", `: ${nested("$(echo ", ")", 17)}; echo done`] };
    const rules = [
      { commandDenylist: ["tool"] },
      { antiLeak: { forbiddenPaths: ["keys"] } },
      { antiLeak: { forbiddenNames: [".env"] } },
    ];
    for (const policy of rules)
      await expect(new LocalSandbox({ mode: "local", root, ...policy }).run(run)).rejects.toThrow(
        "nested too deeply",
      );
    expect((await new LocalSandbox({ mode: "local", root }).run(run)).stdout).toBe("done\n");
  });
});

describe("where a part of a line ends", () => {
  it("takes the whole name of a variable or of a file number, however long", async () => {
    const name = "n".repeat(300);
    expect((await check(`${name}=tool; $${name}`)).denied?.program).toBe("tool");
    expect((await check(`{${name}}>/dev/null tool`)).denied?.program).toBe("tool");
    expect((await check(`${"0".repeat(60)}2>/dev/null tool`)).denied?.program).toBe("tool");
  });

  it("goes past a redirect and a here-document in a `${…}`", async () => {
    for (const value of ["$(cat < <(echo a))", "$(cat <<E\na\nE\n)", '$(cat <<"E$x"\na\nE$x\n)'])
      expect((await check(`: \${x:-${value}}; tool`)).denied?.program).toBe("tool");
  });

  it("ends a here-document at its word without the quotes", async () => {
    for (const [word, end] of [
      ['"E$x"', "E$x"],
      ["'E'$x", "E$x"],
      ["\\E$x", "E$x"],
    ] as const) {
      expect((await check(`cat <<${word}\n$(tool)\n${end}\nls`)).denied).toBeUndefined();
      expect((await check(`cat <<${word}\na\n${end}\ntool`)).denied?.program).toBe("tool");
    }
  });

  it("does not take a line for read when shells may end a here-document in it elsewhere", async () => {
    for (const line of [
      "cat <<EOF\nE\\\nOF\nls",
      'cat <<"$(a)"\na\n$(a)\nls',
      "cat <<EOF\na \\\nEOF\nls",
    ])
      expect(lexShellLine(line).unread).toBe(true);
    expect(lexShellLine("cat <<EOF\na \\\\\nEOF\nls").unread).toBe(false);
  });
});
