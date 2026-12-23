import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import { joinedLines } from "./shell-line-lexer.js";

// Where a `${…}`, a `$[…]`, a sum or a here-document ends, and a sign that `\` at the end of a line splits.
const root = mkdtempSync(path.join(tmpdir(), "omega-ends-"));
const mark = path.join(root, "ran");
mkdirSync(path.join(root, "bin"));
writeFileSync(path.join(root, "bin", "prog"), `#!/bin/sh\necho ran >> '${mark}'\n`);
chmodSync(path.join(root, "bin", "prog"), 0o755);
writeFileSync(path.join(root, "a"), "x\n");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const env = { HOME: root, PATH: `${path.join(root, "bin")}:/usr/bin:/bin` };
const sandbox = new LocalSandbox({
  mode: "local",
  root,
  inheritEnv: false,
  env,
  commandDenylist: ["prog"],
});
async function passes(command: string, line: string): Promise<boolean> {
  const { refusal, unresolved } = await sandbox.inspectCommand({ command, args: ["-c", line] });
  return refusal === undefined && unresolved.length === 0;
}
const shells = ["bash", "dash"].filter((name) =>
  ["/bin", "/usr/bin"].some((folder) => existsSync(path.join(folder, name))),
);
function runsIn(shell: string, line: string): boolean {
  rmSync(mark, { force: true });
  spawnSync(shell, ["-c", line], { cwd: root, env, input: "", timeout: 10_000 });
  return existsSync(mark);
}

// Each runs `prog` in one of the shells.
const RUNS = [
  "echo ${x:-$'\\''} ; prog f ; echo 'a}' \"'\" #\"",
  "echo ${x-{}; prog #}",
  'echo "${x-\'}"; prog #\'}"',
  'echo ${x-"\\"}"}; prog #"}',
  'echo "${x-${y-\'}}"; prog #\'}}"',
  "echo ${x-${y-{}}; prog #}",
  "echo \"${x-$'\\''}\"; prog #'}\"",
  "echo ${x-`echo '`}; prog #'}",
  'echo ${x-"$(echo "}")"}; prog #"}',
  "cat <<E\n${x-'}\nE\nprog #'}\nE",
  "echo ${x-<(prog)}",
  "echo $[ 1 ${x:+a[0] #} ] ; prog",
  "echo $(( ${x:+'(('} 1 )) ; prog ; echo '))' #'",
  "(( ${x:+'(('} 1 )) ; prog ; echo '))' #'",
  "echo $\\\n'\\'' ; prog #'",
  "cat <\\\n<E\na\nE\nprog",
  "> \\\n out prog",
  "2\\\n>x prog",
  "1\\\n2>x prog",
  "{fd\\\n}>x prog",
  "cx=prog; c=echo; $c\\\nx f",
  'f \\\n() { "$@"; }; f prog',
  "cat <<E\na\\\nE\n'\nE\nprog #'",
  "cat <<E\nE\\\n\nprog\nE",
  "cat <<-E\n\ta\\\n\tE\n'\n\tE\nprog #'",
  'BASH_REMATCH=; [[ prog =~ .* ]]; trap $BASH_REMATCH "" EXIT',
];
const HARMLESS = [
  'echo "${x:-\'a\'}" ${y:-"b c"} ${z:-{}}',
  'echo "${x%\'}\'}" "${x#\'{\'}" ${x//"\'"/}',
  'x=1; echo "${x%"${x#?}"}" ${x##*/} ${#x}',
  'echo "$((${#x} + 1))" $(( (1+2) * (3+4) )) $[1+2]',
  "ls |\\\ncat",
  "ls &&\\\necho a",
  "echo a \\\n  b >\\\n  /dev/null",
  "cat <<E\na \\\nb\n${x:-c}\nE",
  "cat <<'E'\na\\\nE",
  'trap "" TERM; trap \'\' INT HUP; ls',
  "time ls; time -p ls; time -- ls",
];

describe("the end of an expansion or a here-document", () => {
  it.each(RUNS)("does not hide what runs after it: %j", async (line) => {
    for (const shell of shells)
      if (runsIn(shell, line)) expect(await passes(shell, line)).toBe(false);
    expect((await passes("bash", line)) && (await passes("sh", line))).toBe(false);
  });
  it.each(HARMLESS)("is not asked about in %j", async (line) => {
    expect([await passes("bash", line), await passes("dash", line)]).toEqual([true, true]);
  });
  it("is asked about where Bash 5.3 runs the commands of a `${ …; }`", async () => {
    expect(await passes("bash", "echo ${ prog; }")).toBe(false);
    expect(await passes("bash", "echo ${| prog; }")).toBe(false);
  });
  it("is found in time that grows with the line, however often it is missing", async () => {
    for (const piece of [
      "$[",
      "${x:-",
      '"${x-$(echo "',
      "$((''+",
      "\"${x-'a'}\" ",
      "[",
      "<<E\nE\\\n",
    ]) {
      const from = performance.now();
      await passes("dash", `echo ${piece.repeat(12_000 / piece.length)}`);
      expect(performance.now() - from, piece).toBeLessThan(3_000);
    }
  });
});

describe("`time` with an option", () => {
  it.each([
    "time -v prog",
    "time -p -f %e prog",
    "echo a | time -v prog",
    "o=-v; time $o prog",
    "time >x -v prog",
  ])("is the program of that name, which starts another: %s", async (line) => {
    expect(await passes("dash", line)).toBe(false);
    expect(await passes("bash", line)).toBe(false);
  });
  it("is not asked about for a program that may run", async () => {
    expect(await passes("dash", "time -f %e ls")).toBe(true);
  });
});

describe("`set` and `shift`, however the line writes them", () => {
  it.each([
    "s''et -- prog; $1",
    's"e"t prog; $1',
    "\\s\\et prog; $1",
    "se\\\nt prog; $1",
    "x=e; s${x}t prog; $1",
    "x=e; [ a ] && command s${x}t prog; $@",
    "s{et,xx} prog; $2",
    "x=e; for i in 1 2; do $1; s${x}t prog; done",
    "x=e; s${x}t prog; for y; do $y; done",
  ])("change what $1 is: %j", async (line) => {
    for (const shell of shells)
      if (runsIn(shell, line)) expect(await passes(shell, line)).toBe(false);
    expect(await passes("bash", line)).toBe(false);
  });
  it.each(['ls "$1"; echo reset', "x=se; echo ${x}t $1", 'git config --get x; ls "$@"'])(
    "are not asked about in %j, which has none",
    async (line) => {
      expect(await passes("bash", line)).toBe(true);
    },
  );
});

it("joins the lines that a backslash continues", () => {
  expect(joinedLines("a\\\nb \\\n c\n")).toBe("ab  c\n");
});
