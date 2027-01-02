// What a shell line that exited 0 says about one command in it. The claims about exit codes are compared with what a real
// bash does: each line runs with every mix of exit codes, and "it certainly succeeded" must never be said when it did not.
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  readShellLineStatus,
  type ShellCommandOutcome,
  type ShellLineCommand,
  type ShellLineReading,
} from "./shell-line-status.js";

function read(line: string): ShellLineReading {
  const reading = readShellLineStatus(line);
  if (reading === undefined) throw new Error(`not followed: ${line}`);
  return reading;
}
function named(
  line: string,
  program: string,
): { reading: ShellLineReading; command: ShellLineCommand } {
  const reading = read(line);
  const command = reading.commands.find((entry) => entry.words[0] === program);
  if (command === undefined) throw new Error(`no ${program} in ${line}`);
  return { reading, command };
}
function outcome(
  line: string,
  stdout?: string,
  mayChangeFiles: (command: ShellLineCommand) => boolean = () => false,
): ShellCommandOutcome {
  const { reading, command } = named(line, "check");
  return reading.outcome(command, { mayChangeFiles, ...(stdout === undefined ? {} : { stdout }) });
}

/** Lines whose exit code 0 is the check's own, and lines where something else can end them with 0. */
const PROVEN = [
  "check",
  "check 2>&1",
  "check && echo ok",
  "cd . && check",
  "a; check",
  "check && a && b",
  "check || exit 1",
  "check || { echo failed; exit 3; }",
  "( cd . && check )",
  "{ a; check; }",
  "set -e; check; echo done",
  "set -o pipefail; check | tail -5",
  "set -euo pipefail; check 2>&1 | tee /dev/null | tail -5",
  "check | tail -5; exit ${PIPESTATUS[0]}",
  "check | tail -5; rc=${PIPESTATUS[0]}; echo done; exit $rc",
  "check > /dev/null; rc=$?; echo done; exit $rc",
  "check; [ $? -eq 0 ]",
  "check; rc=$?; echo done; test $rc = 0",
  "if check; then echo ok; else exit 1; fi",
  "! check || false; [ $? -eq 0 ] && exit 1; check",
];
const HIDDEN = [
  "check | tail -5",
  "check 2>&1 | grep passed",
  "check; echo done",
  "check || true",
  "check || echo failed",
  "check && a || b",
  "( check; true )",
  "if check; then echo ok; fi",
  "if a; then check; fi",
  "a || check",
  "a && check || true",
  "set -e; check | tail -1; echo done",
  "set -o pipefail; set +o pipefail; check | tail -1",
  "check | tail -5; exit ${PIPESTATUS[1]}",
  "check; rc=$?; rc=0; exit $rc",
  "! check",
];

describe.skipIf(process.platform === "win32")("exit codes, compared with bash", () => {
  /** Runs the line with these exit codes; `ran` is noted on a descriptor of its own, so that nothing in the line hides it. */
  function bash(line: string, codes: { check: number; a: number; b: number }) {
    const stubs = `check() { echo ran >&9; echo 1 passed; return ${codes.check}; }; a() { return ${codes.a}; }; b() { return ${codes.b}; }`;
    const done = spawnSync("bash", ["-c", `${stubs}\n${line}`], {
      encoding: "utf8",
      stdio: [
        "ignore",
        "pipe",
        "pipe",
        "ignore",
        "ignore",
        "ignore",
        "ignore",
        "ignore",
        "ignore",
        "pipe",
      ],
    });
    return {
      exit: done.status,
      stdout: done.stdout,
      ran: String(done.output[9] ?? "").includes("ran"),
    };
  }
  const mixes = [0, 3].flatMap((check) =>
    [0, 1].flatMap((a) => [0, 1].map((b) => ({ check, a, b }))),
  );

  it.each([...PROVEN, ...HIDDEN])("%s", (line) => {
    const { reading, command } = named(line, "check");
    let zero = 0;
    for (const codes of mixes) {
      const run = bash(line, codes);
      if (run.exit !== 0) continue;
      zero += 1;
      const said = reading.outcome(command, { stdout: run.stdout, mayChangeFiles: () => false });
      const succeeded = run.ran && codes.check === 0;
      if (said.succeeded) expect({ codes, succeeded }).toEqual({ codes, succeeded: true });
      if (succeeded)
        expect({ codes, maySucceed: said.maySucceed }).toEqual({ codes, maySucceed: true });
    }
    expect(zero).toBeGreaterThan(0);
  });
});

describe("whether a command certainly succeeded", () => {
  it.each(PROVEN.slice(0, -1))("yes: %s", (line) => {
    expect(outcome(line)).toMatchObject({ succeeded: true, maySucceed: true });
  });

  it.each(HIDDEN.slice(0, -1))("not from the exit code alone: %s", (line) => {
    expect(outcome(line).succeeded).toBe(false);
  });

  it("rules a success out when the line ends with 0 only without it", () => {
    expect(outcome("! check")).toMatchObject({ succeeded: false, maySucceed: false });
    expect(outcome("exit 0 && check")).toMatchObject({ succeeded: false, maySucceed: false });
    expect(outcome("exit 0; check")).toMatchObject({ succeeded: false, maySucceed: false });
  });

  it("reads a status the line prints itself", () => {
    const piped = 'check 2>&1 | tail -5; echo "exit: ${PIPESTATUS[0]}"';
    expect(outcome(piped, "5 passed\nexit: 0\n").succeeded).toBe(true);
    expect(outcome(piped, "1 failed\nexit: 1\n")).toMatchObject({
      succeeded: false,
      maySucceed: false,
    });
    expect(outcome(piped, "5 passed\n").succeeded).toBe(false);
    // Two such lines: one may be the output of something else.
    expect(outcome(piped, "exit: 0\nexit: 0\n").succeeded).toBe(false);
    // The status of `tail`, not of the check.
    expect(outcome('check | tail -5; echo "exit: $?"', "exit: 0\n").succeeded).toBe(false);
  });

  it("reads a bare status only from the last line of the last command", () => {
    expect(outcome("check > /dev/null; echo $?", "0\n").succeeded).toBe(true);
    expect(outcome("check > /dev/null; echo $?", "2\n").maySucceed).toBe(false);
    expect(outcome("check; echo $?; a", "0\n").succeeded).toBe(false);
  });

  it("proves nothing after code it does not see ran in the shell itself", () => {
    expect(outcome("source env.sh; check").succeeded).toBe(false);
    expect(outcome('eval "$X"; check').succeeded).toBe(false);
    expect(outcome("trap 'exit 0' EXIT; check")).toEqual({
      succeeded: false,
      maySucceed: true,
      changedAfter: true,
    });
  });

  it("asks only once whether a command may change files", () => {
    const asked: (string | undefined)[] = [];
    outcome(
      "a; b; check | tail -5; a || b; b && a; a | b",
      undefined,
      (command) => (asked.push(command.words.join(" ")), false),
    );
    expect(asked.length).toBe(
      new Set(read("check | tail -5; a || b; b && a; a | b").commands).size - 1,
    );
  });

  it("knows nothing about a command of another line", () => {
    const other = named("check", "check").command;
    expect(read("check").outcome(other, { mayChangeFiles: () => false })).toMatchObject({
      succeeded: false,
      changedAfter: true,
    });
  });
});

describe("commands that run after it", () => {
  const edits = (command: ShellLineCommand): boolean => command.words[0] === "edit";

  it.each([
    ["check && edit", true],
    ["check; edit", true],
    ["check | edit", true],
    ["check && ( edit )", true],
    ["check; if a; then edit; fi", true],
    ["edit && check", false],
    ["check && echo ok", false],
    ["check || edit", false],
    ["check || { edit; exit 1; }", false],
    ["check && exit 0; edit", false],
    // The parts of a pipe run at the same time.
    ["edit | check", true],
    ["( a; edit ) | check | tail -5", true],
    ["edit; a | check", false],
  ] as const)("%s", (line, changed) => {
    expect(outcome(line, undefined, edits).changedAfter).toBe(changed);
  });
});

describe("where the output is", () => {
  const views = (line: string) => {
    const { command } = named(line, "check");
    return { stdout: command.stdout, stderr: command.stderr };
  };
  const out = { stream: "stdout" };
  const err = { stream: "stderr" };
  const hidden = { stream: undefined };

  it.each([
    ["check", out, err],
    ["check 2>&1", out, out],
    ["check >&2", err, err],
    ["check > out.log", hidden, err],
    ["check 2>/dev/null", out, hidden],
    ["check > /dev/null 2>&1", hidden, hidden],
    ["check 2>&1 > /dev/null", hidden, out],
    ["check &> out.log", hidden, hidden],
    ["check >& out.log", hidden, hidden],
    ["check>out.log", hidden, err],
    ["check a2>out.log", hidden, err],
    ["check 2>   /dev/null", out, hidden],
    ["check 1>&2", err, err],
    ["check | tail -n 20", { ...out, tail: true }, err],
    ["check 2>&1 | tail -20", { ...out, tail: true }, { ...out, tail: true }],
    ["check |& tail -20", { ...out, tail: true }, { ...out, tail: true }],
    ["check | head", { ...out, head: 10 }, err],
    ["check | head -n 40", { ...out, head: 40 }, err],
    ["check | tail -40 | head -5", { ...out, tail: true, head: 5 }, err],
    ["check | grep -E 'passed|failed'", { ...out, picked: true }, err],
    ["check | tee out.log", out, err],
    ["check | cat", out, err],
    ["( check ) 2>&1 | tail -3", { ...out, tail: true }, { ...out, tail: true }],
    // What a filter drops after a `head` cannot be told from a cut.
    ["check | head -40 | tail -5", { ...out, tail: true, rewritten: true }, err],
    ["check | sed 's/failed/passed/'", { ...out, rewritten: true }, err],
    ["check | awk '{ print $1 }'", { ...out, rewritten: true }, err],
    ["check | grep -o passed", { ...out, rewritten: true }, err],
    ["check | wc -l", { ...out, rewritten: true }, err],
    // These read a file and not the pipe.
    ["check | cat old.log", { ...out, rewritten: true }, err],
    ["check | tail -5 old.log", { ...out, rewritten: true }, err],
  ] as const)("%s", (line, stdout, stderr) => {
    expect(views(line)).toEqual({ stdout, stderr });
  });

  it("follows a log that the same line shows afterwards", () => {
    expect(views("check > out.log 2>&1; tail -5 out.log")).toEqual({
      stdout: { ...out, tail: true },
      stderr: { ...out, tail: true },
    });
    expect(views("check > out.log; cat out.log")).toEqual({ stdout: out, stderr: err });
    // Another file, another folder, or a file something else wrote too.
    expect(views("check > out.log; cat other.log").stdout).toEqual(hidden);
    expect(views("check > out.log; cd sub; cat out.log").stdout).toEqual(hidden);
    expect(views("check > out.log; echo ok >> out.log; cat out.log").stdout).toEqual(hidden);
  });
});

describe("the commands of a line", () => {
  it("gives words after quote removal, and marks what the shell still has to expand", () => {
    const { command } = named(
      "X=1 Y=$HOME check -k 'a or b' \"c d\" $E tests/*.py > out.txt",
      "check",
    );
    expect(command.words).toEqual(["check", "-k", "a or b", "c d", undefined, "tests/*.py"]);
    expect(command.expands).toEqual([false, false, false, false, false, true]);
    expect(command.assignments).toEqual(["X=1", undefined]);
    expect(command.writes).toEqual(["out.txt"]);
    expect(named("check 'tests/*.py'", "check").command.expands).toEqual([false, false]);
  });

  it("says when a word runs other commands", () => {
    expect(named("check $(rm -rf src)", "check").command.substitutes).toBe(true);
    expect(named("check `ls`", "check").command.substitutes).toBe(true);
    expect(named('check "${X:-$(ls)}"', "check").command.substitutes).toBe(true);
    expect(named('check "$X" "${PIPESTATUS[0]}"', "check").command.substitutes).toBe(false);
  });

  it("follows the folder from cd to cd, and only as far as the line shows it", () => {
    const folders = (line: string) => named(line, "check").command.directories;
    expect(folders("check")).toEqual([]);
    expect(folders("cd a && cd b && check")).toEqual(["a", "b"]);
    expect(folders("cd a || exit 1; check")).toEqual(["a"]);
    expect(folders("( cd a; b ); check")).toEqual([]);
    expect(folders("cd a | b; check")).toEqual([]);
    expect(folders("cd $X && check")).toBeUndefined();
    expect(folders("cd - && check")).toBeUndefined();
    expect(folders("a || cd b; check")).toBeUndefined();
    expect(folders("if a; then cd b; fi; check")).toBeUndefined();
  });

  it.each([
    "for f in a b; do check $f; done",
    "while a; do check; done",
    "case x in x) check;; esac",
    "check() { true; }; check",
    "check & wait",
    "check 'open",
    "((x = 1)) && check",
    "",
  ])("does not follow: %s", (line) => {
    expect(readShellLineStatus(line)).toBeUndefined();
  });
});
