import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseShellEvents } from "./shell-line-commands.js";
import { guardShellCommand, type ShellLineVerdict } from "./shell-line-guard.js";
import { lexShellLine } from "./shell-line-lexer.js";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-readings-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function check(line: string, shell = "bash", programs: string[] = []): Promise<ShellLineVerdict> {
  return guardShellCommand([shell, "-c", line], {
    root,
    cwd: root,
    env: { PATH: "/usr/bin:/bin" },
    denylist: ["tool"],
    deniedProgram: (program) => program === "tool",
    onProgram: (words) => programs.push(String(words[0])),
  });
}

/** Lines whose parts end in one place or in another, by the reading. */
const LINES: ReadonlyArray<readonly [line: string, shell?: string]> = [
  [": ${y:-$(((\n1<<2))\n)}; tool"],
  [": ${y:-$(: $(( # ')'))\n)}; tool"],
  [': "${y:-$(((\n<<a\n))\n)}"; tool'],
  ["(: $[ ${x]); tool"],
  [": $[ ${x1 ]\ntool"],
  [": $[ <( ]\ntool"],
  ["(: $[<(;]\n); tool"],
  [": $(: ${a[<<(]}); tool"],
  [": ${y:-$(: ${x:-<<(}\n)}; tool"],
  [": <(: ${x#<<(}\n); tool"],
  [": ${y:-$(a[(1]+=1\n)}; tool"],
  [": ${y:-$(a[<<a]+=1\n)}; tool"],
  [": ${y:-$(a[(;]=1\n)}; tool"],
  [": ${y:-$(a=([(]]=1)\n)}; tool"],
  [": ${y:-$(a=(case a in a#)\n)}; tool"],
  [': "${y:-$(for (( # \\);0;)); do :; done\n)}"; tool'],
  [": $(: <<a$((1))\na\na$((1))); tool"],
  ["(: ${x:`<}); tool", "dash"],
  ["(: ${x:$( }\n); tool", "dash"],
  ["a=((1\ntool\n))"],
  ["$(a=((1\ntool\n))"],
  ["a[1; tool\n]", "dash"],
  ["a[x | tool ]", "dash"],
  ["((\n'))'\ntool\n) )"],
  ["<(a=(\\)) #'\ntool"],
  [": $[${x1<<2]\ntool"],
  ["(: $[ ${x<< ]\n); tool"],
  ["(: $[<<`]; tool)", "dash"],
  ["a=([<(tool)]=1)"],
  ["a[<(tool)] b"],
  [": ${x:-<(}; : $(: # )\n); f() { tool; }; f", "dash"],
];
const FORMS: ReadonlyArray<(part: string) => string> = [
  (part) => `: $[${part}]; tool`,
  (part) => `(: $[ ${part} ]\n); tool`,
  (part) => `: \${x:-${part}}; tool`,
  (part) => `: "\${x#${part}}"; tool`,
  (part) => `: $'${part}'; tool`,
  (part) => `: <<${part}\nb\n${part}\ntool`,
  (part) => `: \${y:-$(a[${part}]+=1\n)}; tool`,
  (part) => `a=((${part}\ntool\n))`,
  (part) => `a[${part}; tool\n]`,
];
const PARTS = [
  "1",
  "(",
  ")",
  "[",
  "]",
  "{",
  "}",
  "'",
  '"',
  "`",
  "#",
  "\\",
  "<<",
  "<(",
  "$(",
  "${x",
  "$x",
  "'\"'",
  '""',
  "\\c",
  "\\)",
  "a[1]",
  "1<<2",
  "(1)",
  "$(b)",
  "case a in a",
];

describe("a line that can be read in two ways", () => {
  it("is refused when either reading finds a refused program", async () => {
    for (const [line, shell] of LINES)
      expect([line, (await check(line, shell)).denied?.program]).toEqual([line, "tool"]);
  });

  it("is refused for each program that the simpler reading starts", async () => {
    let found = 0;
    for (const form of FORMS)
      for (const part of PARTS) {
        const line = form(part);
        const starts = parseShellEvents(lexShellLine(line, false, true).tokens).some(
          (event) =>
            event.kind === "command" &&
            event.words.length === 1 &&
            event.words[0]!.parts.length === 1 &&
            event.words[0]!.parts[0]!.kind === "text" &&
            event.words[0]!.parts[0]!.text === "tool",
        );
        if (!starts) continue;
        found += 1;
        for (const shell of ["bash", "dash"])
          expect([shell, line, (await check(line, shell)).denied?.program]).toEqual([
            shell,
            line,
            "tool",
          ]);
      }
    expect(found).toBeGreaterThan(100);
  });

  it("is refused in the simpler reading too for a command that may follow an assignment", async () => {
    for (const line of [
      ': ${y:-$(((\n1<<2))\n)}; a=(b)""c tool',
      '(: $[ ${x]); a=(b)""c tool',
      'echo ${y:-$(<<E a=(b)""c tool\nq\nE)}',
      'echo ${y:-$(<<E a=(b)"\\\n"c tool\nq\nE)}',
      "(: $[ ${x]); a=(b)$'\\0x'\"y\"c tool",
      "(: $[ ${x]); a=(b)\"y\"$'\\0' tool",
    ])
      expect([line, (await check(line)).denied?.program]).toEqual([line, "tool"]);
  });

  it("is read once when both ways give the same", async () => {
    for (const line of [
      "echo ${x:-a}; ls $((1 + 2))",
      "cat <<'E'\n$(a)\nE\nls",
      "x=$[1 + 2]; echo $'a\\tb' ''",
      'for f in a b; do echo "${f%.c}" ""; done',
    ]) {
      expect([line, lexShellLine(line).differs]).toEqual([line, false]);
      const programs: string[] = [];
      expect((await check(line, "bash", programs)).unresolved).toEqual(
        (await check(line)).unresolved,
      );
      expect(programs).toHaveLength(line.startsWith("x=") ? 1 : 2);
    }
  });

  it("is left where the second reading would take long, and names that as the reason", async () => {
    const part = ": $[ ${x:-]} ]; ";
    expect(lexShellLine(part).differs).toBe(true);
    const few = await check(`${part}${"a; ".repeat(300)}`);
    expect(few.unfinished).toBeUndefined();
    const many = await check(`${part}${"a; ".repeat(3500)}`);
    expect(many.unfinished).toContain("too long to check");
    expect((await check(`${"a; ".repeat(3500)}`)).unfinished).toBeUndefined();
  }, 30_000);

  it("is left where the second reading would meet very many words or signs", async () => {
    const words = await check(`: $[ \${x:-]} ]; ${"xargs ".repeat(3000)}`);
    expect(words.unfinished).toContain("too long to check");
    const signs = await check(`: $[ \${x:-]} ]; ls ${"a ".repeat(160_000)}`);
    expect(signs.unfinished).toContain("too long to check");
  }, 30_000);

  it("compares the programs of the two readings only when there are two", async () => {
    const compared = async (line: string): Promise<number> => {
      const written = vi.spyOn(JSON, "stringify");
      try {
        await check(line);
        return written.mock.calls.filter(
          ([value]) => Array.isArray(value) && Array.isArray(value[0]),
        ).length;
      } finally {
        written.mockRestore();
      }
    };
    expect(await compared("ls a; xargs xargs ls b")).toBe(0);
    expect(await compared("ls $[ ${x:-]} ]; xargs xargs ls b")).toBeGreaterThan(0);
  });

  it("names a program once when it is read twice", async () => {
    const line = "echo $[ ${x:-]} ]; ls";
    expect(lexShellLine(line).differs).toBe(true);
    const programs: string[] = [];
    await check(line, "bash", programs);
    expect(programs.filter((name) => name === "ls")).toHaveLength(1);
  });
});
