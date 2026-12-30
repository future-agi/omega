import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import { lexShellLine, plainText } from "./shell-line-lexer.js";

// Bash reads `NAME[…]=value` in one piece where a command begins, whatever blanks and signs stand in the index, and runs the program
// behind it. zsh leaves out a `\` at the very end, and takes the digit of `1&>file` for a descriptor. Each line is judged by the check
// and run by the real shell, where it is installed: a denied program that runs has to be refused.

let dir = "";
let env: Record<string, string> = {};
let box: LocalSandbox;
const has = (shell: string): boolean =>
  ["/bin", "/usr/bin"].some((folder) => existsSync(path.join(folder, shell)));

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "omega-array-elements-"));
  writeFileSync(path.join(dir, "denied"), `#!/bin/sh\n: > '${path.join(dir, "ran")}'\n`);
  chmodSync(path.join(dir, "denied"), 0o755);
  env = { PATH: `${dir}:/usr/bin:/bin`, HOME: dir };
  box = new LocalSandbox({
    mode: "local",
    root: dir,
    inheritEnv: false,
    env,
    commandDenylist: ["denied"],
  });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function runs(shell: string, line: string): boolean {
  rmSync(path.join(dir, "ran"), { force: true });
  spawnSync(shell, ["-c", line], { cwd: dir, env, input: "", timeout: 5_000 });
  return existsSync(path.join(dir, "ran"));
}
const judge = (shell: string, line: string) =>
  box.inspectCommand({ command: shell, args: ["-c", line] });

const BASH = [
  "a[ ]= denied",
  "a[1 + 1]=2 denied",
  "a[ 1]=x denied",
  "a[1 ]+=x denied",
  "a[\t]= denied",
  "a[b[1]]= denied",
  "a[b[ 1 ]]=2 denied",
  "a[1 | 2]=3 denied",
  "a[1 ? 2 : 3]= denied",
  "a[(1 + 2) * 3]= denied",
  "a[ ( ]= denied",
  "a[ ( ]=1 denied # ) ]=2",
  "a[ ${x:-]} ]= denied",
  "a[ $(echo ]) ]= denied",
  "a[ $'\\'' ]= denied",
  "a['']= denied",
  'a["b c"]= denied',
  "a[ \\$'\\']= denied",
  "a[)#]; denied",
  "x=1 a[1 + 1]=2 y=3 denied",
  ">/dev/null a[ ]= denied",
  "echo a; >/dev/null a[ ]= denied",
  "if a[ ]= denied; then :; fi",
  "{ a[ ]= denied; }",
  "(a[ ]= denied)",
  "echo a && a[1 + 1]= denied",
  "echo $(a[1 + 1]= denied)",
  "case x in x) a[ ]= denied;; esac",
  'a[1 + 1]="b c" denied',
  "a[1 + 1]=2 eval denied",
];

describe.skipIf(process.platform === "win32")("a program behind the element of an array", () => {
  it.each(BASH)("is refused: %j", async (line) => {
    expect((await judge("bash", line)).refusal).toContain("denied");
    if (has("bash")) expect(runs("bash", line)).toBe(true);
  });

  it("is refused in the index too", async () => {
    for (const line of ["a[$(denied) + 1]=2", "a[1 + `denied`]=2"]) {
      expect((await judge("bash", line)).refusal, line).toContain("denied");
      if (has("bash")) expect(runs("bash", line), line).toBe(true);
    }
  });

  it("is no program where no assignment may stand, and the word of another command stays its word", async () => {
    for (const line of [
      "echo a[ ]= denied",
      "a[1 + 1]=2",
      "a[1 + 1]=2; ls",
      "[ a = b ]",
      "ls a[1]",
      "grep '[ ]=' a",
    ])
      expect(await judge("bash", line), line).toMatchObject({ unresolved: [] });
    expect((await judge("bash", "echo a[ ]= denied")).refusal).toBeUndefined();
  });

  it("is one word with its value, and the line is read in the other way too", () => {
    const { tokens, differs } = lexShellLine("a[1 + 1]=2 ls");
    expect(tokens.map((token) => (token.kind === "word" ? plainText(token) : token.kind))).toEqual([
      "a[0]=2",
      "ls",
    ]);
    expect(differs).toBe(true);
    expect(lexShellLine("a[1]=2 ls").differs).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("what only zsh reads so", () => {
  it.each([
    "denied\\",
    "echo a; denied\\",
    "1&>/dev/null denied",
    "1= denied",
    "x=1 2+=a denied",
    "2&>>/dev/null denied",
    "echo a; 1&> /dev/null denied",
  ])("is refused: %j", async (line) => {
    expect((await judge("zsh", line)).refusal).toContain("denied");
    if (has("zsh")) expect(runs("zsh", line)).toBe(true);
  });

  it("changes nothing for an ordinary line", async () => {
    for (const line of [
      "echo a\\",
      "echo 1&>/dev/null",
      "ls 2>&1",
      "12&>/dev/null ls",
      "echo denied 1&>/dev/null",
    ])
      expect(await judge("zsh", line), line).toEqual({ unresolved: [] });
  });
});
