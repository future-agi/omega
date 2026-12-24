import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { guardShellCommand, type ShellLineVerdict } from "./shell-line-guard.js";
import { lexShellLine } from "./shell-line-lexer.js";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-places-")));
  mkdirSync(path.join(root, "keys"));
  writeFileSync(path.join(root, "keys", "k1"), "1\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function check(line: string, shell = "bash"): Promise<ShellLineVerdict> {
  const file = path.join(root, "keys", "k1");
  return guardShellCommand([shell, "-c", line], {
    root,
    cwd: root,
    env: { PATH: "/usr/bin:/bin" },
    denylist: ["tool"],
    deniedProgram: (program) => program === "tool",
    protectedPathOf: async (candidate) => (candidate === file ? "keys/k1" : undefined),
    protectedTargets: [{ path: file, matched: "keys/k1" }],
  });
}

describe("a word after `coproc`", () => {
  it.each([
    "coproc x=1 tool { a",
    "coproc >f tool if a; wait",
    "coproc tool >f { a; wait",
    "time coproc x=1 tool { a; wait",
    "! coproc >f tool if a; wait",
    "coproc\ntool { a; wait",
    "coproc tool while a; wait",
    "shopt -s expand_aliases; alias coproc=env\ncoproc tool { a",
    'coproc() { "$@"; }\ncoproc tool { a',
    "coproc case if in if) tool;; esac",
  ])("is still judged as a program: %s", async (line) => {
    for (const shell of ["bash", "sh", "ksh", "zsh"])
      expect([shell, (await check(line, shell)).denied?.program]).toEqual([shell, "tool"]);
  });
});

describe("a protected path", () => {
  it("is found in such a command, and in the values of an array", async () => {
    for (const line of [
      "a[1 + 2]=3 wc keys/k1",
      "a=([1 + 2]=keys/k1); wc ${a[3]}",
      "a[1 + 2]=keys/k1",
    ])
      expect([line, (await check(line)).protectedPath?.matched]).toEqual([line, "keys/k1"]);
  });
});

describe("a line without a denied program or a protected path", () => {
  it.each([
    "a[1 + 2]=3; ls",
    "a[1 + 2]=3 ls",
    "a=([1 + 2]=x ['a b']=y); ls",
    "((1 + (2))); ls",
    "echo a[1 ; ls",
    "for i in a[1 ; do ls; done",
    "[[ ( a == b ) ]] && ls",
    "coproc NAME { ls; }",
    "case esac in (esac) ls;; [b ]) :;; esac",
  ])("is clean: %s", async (line) => {
    const found = await check(line);
    expect([found.denied, found.protectedPath, found.unfinished, found.unresolved]).toEqual([
      undefined,
      undefined,
      undefined,
      [],
    ]);
  });

  it("reads a script twice only where an array element changes which words the line has", async () => {
    const once = [
      "a[$i]=1",
      "a[${i}]+=1; ls",
      'a["$k"]="$(date)"',
      "for i in 1 2; do a[$i + 1]=x\ndone",
      "(a[$((i+1))]=1)",
      "a[$i]=1 & ls",
      "echo a[$i]=1",
      "a[$i]",
    ];
    const twice = [
      "a[1 + 1]=2",
      "a[$i]=1 ls",
      "a=([$i]=1)",
      "a[$i]=1 > out",
      "a[$i]=1 &> out",
      "a[$i]=(1 2)",
      'a[x;"$i"]=1',
    ];
    expect(once.filter((line) => line !== once[3] && lexShellLine(line).differs)).toEqual([]);
    expect(twice.filter((line) => !lexShellLine(line).differs)).toEqual([]);
    // About 40,000 signs, as a long script of a system has them.
    const script = `size[$i]="$(date)"\n${'if [ -n "$a" ]; then echo "$a"; fi\n'.repeat(1_000)}`;
    expect((await check(script)).unfinished).toBeUndefined();
    expect((await check("a[$i]=1 tool x")).denied).toBeDefined();
  }, 30_000);

  it("is read once where many sums may start", async () => {
    const start = performance.now();
    lexShellLine(`echo ${"(".repeat(200_000)}a`);
    expect(performance.now() - start).toBeLessThan(5_000);
  }, 60_000);
});
