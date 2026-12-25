import path from "node:path";
import { describe, expect, it } from "vitest";
import { fieldGlobSegments, matchGlobSegment } from "./shell-line-glob.js";
import { guardShellCommand } from "./shell-line-guard.js";

/** What the check says of `line`, with `held.txt` protected and `prog` denied. */
async function check(
  line: string,
  env: Readonly<Record<string, string>> = {},
  shell = "bash",
  flag = "-c",
) {
  const verdict = await guardShellCommand([shell, flag, line], {
    root: "/work",
    cwd: "/work",
    env,
    denylist: ["prog"],
    deniedProgram: (program) => path.basename(program) === "prog",
    protectedPathOf: async (absolute) =>
      path.basename(absolute) === "held.txt" ? "held.txt" : undefined,
    protectedNames: ["held.txt"],
  });
  if (verdict.denied !== undefined || verdict.protectedPath !== undefined) return "refused";
  return verdict.unresolved.length > 0 ? "asked" : "clean";
}
const loop = (list: string, body = ":"): string => `for x in ${list}; do ${body}; done`;
const READS = 'cat "held.txt$x"';

/** Parts after which `x` holds a new value, or what it held before. */
const PERHAPS: ReadonlyArray<readonly [string, string]> = [
  ["a list without a word", loop("")],
  ["a list from an empty variable", `e=; ${loop("$e")}`],
  ["the arguments of the line", "for x; do :; done"],
  ["the second half of an or", `true || ${loop("a")}`],
  ["the second half of an and", `true && ${loop("a")}`],
  ["a pipeline", `${loop("a")} | true`],
  ["a subshell", `( ${loop("a")} )`],
  ["a condition", `if true; then ${loop("a")}; fi`],
  ["a case", `case b in a) ${loop("a")};; esac`],
  ["the background", `${loop("a")} &\n`],
  ["a list in the background", "x=a && true &\n"],
  ["a loop with a file", `${loop("a")} <in.txt`],
  ["a loop in braces", "for x in a; { :; }"],
  ["a command with a file", "export x=a <in.txt"],
  ["an option that prints", "declare -p x=a"],
  ["the rest of a line with a sum", ": $((n)); x=a\n:"],
  ["a loop after a sum", `: $((n)); ${loop("a")}\n:`],
  ["a name that is read-only", "readonly x\nx=a\n:"],
  ["a name the shell keeps read-only", "UID=5; x=a\n:"],
  ["an index that is empty", "a[]=1; x=a\n:"],
  ["an index that is a sum", "a[n / m]=1; x=a\n:"],
];

describe("a variable in a part of a command line that may not run", () => {
  it.each(PERHAPS)("is read with the value from before it, too: %s", async (_name, part) => {
    expect(await check(`${part}; ${READS}`.replace("\n;", "\n"), { x: "" })).toBe("refused");
    expect(await check(`${part}; ${READS}`.replace("\n;", "\n"), { x: "b" })).not.toBe("refused");
  });

  it.each(PERHAPS)("is read as empty when it had no value: %s", async (_name, part) => {
    expect(await check(`${part}; ${READS}`.replace("\n;", "\n"))).toBe("refused");
  });

  it.each(PERHAPS)("is asked about where a profile may have set it: %s", async (_name, part) => {
    const line = `${part}; cat "in.txt$x"`.replace("\n;", "\n");
    expect(await check(line, {}, "bash", "-lc")).toBe("asked");
    expect(await check(line, { BASH_ENV: "vars.sh" })).toBe("asked");
    expect(await check(`${part}; ${READS}`.replace("\n;", "\n"), {}, "bash", "-lc")).toBe(
      "refused",
    );
  });

  const FOLLOWED = PERHAPS.filter(([, part]) => !/readonly|-p/.test(part));
  it.each(FOLLOWED)(
    "is not asked about where no value changes the answer: %s",
    async (_name, part) => {
      for (const reads of ['echo "$x"', "cat in.txt$x", 'printf %s "$x"'])
        expect(await check(`${part}; ${reads}`.replace("\n;", "\n"))).toBe("clean");
    },
  );

  it("is asked about when the value from before it is not known", async () => {
    expect(await check(`read x; ${loop("a")} | true; ${READS}`)).toBe("asked");
    expect(await check('true && PS4=a; cat "held.txt$PS4"')).toBe("asked");
  });

  it("is not asked about where it is only printed", async () => {
    const login = (line: string) => check(line, {}, "bash", "-lc");
    expect(await login(`${loop("a b")} >out.txt; echo $x`)).toBe("clean");
    for (const reads of [
      "echo $x | sh",
      "echo $x >run.sh",
      "printf -v y %s $x",
      "echo ${x@P}",
      "cat $x",
      "$x",
    ])
      expect(await login(`${loop("a b")} >out.txt; ${reads}`)).toBe("asked");
  });

  it("counts with that value in the list of the next loop", async () => {
    expect(await check(`true && ${loop("a")}; ${loop('"$x"', READS)}`)).toBe("refused");
  });

  it("still counts with the values of the part itself", async () => {
    expect(await check(`true && ${loop('b ""')}; ${READS}`, { x: "b" })).toBe("refused");
    expect(await check(`${loop("rog ab")} | true; p$x`, { x: "b" })).toBe("refused");
  });
});

describe("a variable that certainly has its value", () => {
  it.each([
    ["after a loop", `${loop("a b")}; ${READS}`],
    ["in a loop", loop("a b", READS)],
    ["in a loop that may not run", `true && ${loop("a", READS)}`],
    ["in the next loop over it", `true && ${loop("a")}; ${loop("b", READS)}`],
    ["in a loop over what it held", `true && ${loop("a")}; ${loop("b$x", READS)}`],
    ["after a loop whose errors are thrown away", `${loop("a")} 2>/dev/null; ${READS}`],
    ["set with a file but no command", `x=a <in.txt; ${READS}`],
    ["after a sum of plain numbers", `: $((1 + 2)); x=a\n${READS}`],
    ["after an index that is a number", `a[3]=1; x=a\n${READS}`],
    ["on the line that has the sum", `n=$((n + 1)); x=a; ${READS}`],
  ])("is not asked about: %s", async (_name, line) => {
    expect(await check(line)).toBe("clean");
  });
});

describe("the values of a loop", () => {
  it("hold an empty word in either kind of quotes", async () => {
    for (const word of ['""', "''", 'a ""']) expect(await check(loop(word, READS))).toBe("refused");
    expect(await check(`${loop('""')}; ${READS}`, { x: "b" })).toBe("refused");
  });

  it("are empty for a choice that is none of the list", async () => {
    const line = `select x in a; do ${READS}; break; done`;
    expect(await check(line, { x: "b" })).toBe("refused");
    expect(await check("select x in a; do echo picked; break; done")).toBe("clean");
  });
});

describe("assignments of one command", () => {
  it("are asked about when one reads what another sets", async () => {
    expect(await check("x=a; x= y=$x; echo done")).toBe("asked");
    expect(await check("x=a; x= >out$x")).toBe("asked");
    expect(await check("x=a y=b; echo done")).toBe("clean");
    expect(await check("x=a; y=$x z=$x; echo done")).toBe("clean");
  });
});

describe("a variable the shell fills in itself, and a builtin it may not have", () => {
  it("may hold something else", async () => {
    expect(await check('GROUPS=a; cat "held.txt$GROUPS"')).toBe("asked");
    expect(await check(`declare x=a; ${READS}`, {}, "dash")).toBe("refused");
    for (const sets of ["declare x=a", "time -p x=a", "builtin export x=a", "a[1]=1 x=a"]) {
      expect(await check(`${sets}; ${READS}`, { x: "" }, "dash")).toBe("refused");
      // To a plain sh `a[1]=1` is the name of a program, so `x` is as unknown as in a line that does not set it.
      expect(await check(`${sets}; cat "in.txt$x"`, {}, "dash")).toBe(
        sets.startsWith("a[") ? "asked" : "clean",
      );
    }
    expect(await check(`declare x=a; ${READS}`)).toBe("clean");
  });

  it("may be empty after an assignment with a file, which only bash makes all the same", async () => {
    expect(await check(`x=a <in.txt; ${READS}`, {}, "dash")).toBe("refused");
    expect(await check(`x=a <in.txt; ${READS}`)).toBe("clean");
  });

  it("may be a number that is not there", () => {
    const [segment] = fieldGlobSegments([
      { kind: "digits" },
      { kind: "lit", text: ".name", glob: true },
    ])!.segments;
    for (const name of [".name", "12.name"])
      expect(matchGlobSegment(segment!, name, true, false)).toBe(true);
    expect(matchGlobSegment(segment!, ".other", true, false)).toBe(false);
  });
});

it("reads many loops that may not run in one pass over their values", async () => {
  const seen = { copied: 0 };
  const original = Array.prototype.includes;
  Array.prototype.includes = function (this: unknown[], ...args: [unknown, number?]) {
    seen.copied += this.length;
    return original.apply(this, args);
  };
  try {
    const line = Array.from({ length: 300 }, (_, i) => `false && ${loop(`a${i}`)}`).join("; ");
    expect(await check(line)).toBe("clean");
  } finally {
    Array.prototype.includes = original;
  }
  expect(seen.copied).toBeLessThan(300 * 300);
});

describe("an action of `trap`", () => {
  it.each([
    'trap "" TERM',
    "trap '' INT TERM",
    '(trap "" TERM; sleep 1) & sleep 2',
    "if true; then trap '' 2; fi",
  ])("%s runs nothing later, so nothing is asked", async (line) => {
    expect(await check(line)).toBe("clean");
    expect(await check(line, {}, "sh")).toBe("clean");
  });

  it.each([
    "trap 'echo a' TERM",
    'trap "$ACTION" TERM',
    'trap ""$ACTION TERM',
    'trap "" TERM; trap "$ACTION" INT',
    "trap '' $SIGNALS",
    "trap $NOTHING '' TERM",
    `trap {"",'x;prog;#'} EXIT`,
    "trap $'\\0;prog' EXIT",
    "trap $'' EXIT",
    `BASH_REMATCH=; [[ prog =~ .* ]]; trap "$BASH_REMATCH" EXIT`,
  ])("%s may run something later, so it is asked about", async (line) => {
    expect(await check(line)).not.toBe("clean");
    expect(await check(line, {}, "sh")).not.toBe("clean");
  });

  it("is refused when it runs a denied program", async () => {
    expect(await check("trap '' TERM; trap prog INT")).toBe("refused");
    expect(await check("trap ''prog INT")).toBe("refused");
    expect(await check("trap() { prog; }; trap '' TERM")).toBe("refused");
  });
});

describe("what a shell other than Bash reads differently", () => {
  const verdict = async (shell: string, line: string) => {
    const found = await guardShellCommand([shell, "-c", line], {
      root: "/work",
      cwd: "/work",
      env: {},
      denylist: ["prog"],
      deniedProgram: (program) => path.basename(program) === "prog",
      protectedPathOf: async () => undefined,
    });
    if (found.denied !== undefined) return "refused";
    return found.unresolved.some(({ detail }) => detail.includes("other than Bash")) ? "asked" : "clean";
  };

  it.each([
    String.raw`echo $'\'' ; echo '; echo #'`,
    String.raw`echo $'a\'b' done`,
    String.raw`echo "$(echo $'\'')"`,
  ])("%s ends earlier in another shell, which runs no more for it", async (line) => {
    for (const shell of ["sh", "/bin/dash", "ash", "bash", "/bin/bash"])
      expect([shell, await verdict(shell, line)]).toEqual([shell, "clean"]);
  });

  it.each([
    "grep $'\\t' in.txt",
    String.raw`echo $'a\\' b`,
    String.raw`printf %s $'one\ntwo'`,
    String.raw`echo "it\'s $'\'"`,
    String.raw`echo 'a'\''b'`,
  ])("%s is read the same everywhere, so nothing is asked", async (line) => {
    for (const shell of ["sh", "dash", "bash"])
      expect([shell, await verdict(shell, line)]).toEqual([shell, "clean"]);
  });

  it.each([
    String.raw`echo $'\'' ; echo '; prog #'`,
    "cat <<$'E'\n$E\nprog\nE",
    'cat <<-$"E"\n$E\nprog\nE',
    "echo \"$(cat <<$'E'\n$E\nprog\nE\n)\"",
  ])("%j ends its text at another place there and runs prog", async (line) => {
    for (const shell of ["sh", "/bin/dash"])
      expect([shell, await verdict(shell, line)]).toEqual([shell, "refused"]);
    expect(await verdict("bash", line)).toBe("clean");
  });

  it.each(["cat <<'E'\n$E\nprog\nE", 'cat <<"E"\n\'\nE', "cat <<E\n$'\nE"])(
    "%j is one text everywhere",
    async (line) => {
      for (const shell of ["sh", "dash", "bash"])
        expect([shell, await verdict(shell, line)]).toEqual([shell, "clean"]);
    },
  );

  it.each([
    "time -f %e prog a",
    "time -p -o out.txt prog a",
    "x=1; time -v prog a",
    "o=-f; time $o %e prog a",
    "echo $(time -f %e prog a)",
    "echo a | time -v prog a",
  ])("%s may start the program `time`, which runs prog", async (line) => {
    for (const shell of ["sh", "/bin/dash", "bash"])
      expect([shell, await verdict(shell, line)]).toEqual([shell, "refused"]);
  });

  it.each([
    "time -f %e make",
    "time -p make",
    "time -- make -j4",
    "time make; -f prog",
    "time\n-f x prog",
  ])("%j runs without a question", async (line) => {
    for (const shell of ["sh", "dash", "bash"])
      expect([shell, await verdict(shell, line)]).toEqual([shell, "clean"]);
  });
});

describe("words before a command that every shell reads alike", () => {
  const verdict = async (line: string) => {
    const denied = async (shell: string) =>
      (
        await guardShellCommand([shell, "-c", line], {
          root: "/work",
          cwd: "/work",
          env: {},
          denylist: ["prog"],
          deniedProgram: (program) => path.basename(program) === "prog",
          protectedPathOf: async () => undefined,
        })
      ).denied !== undefined;
    return Promise.all(["bash", "sh"].map(denied));
  };

  it.each([
    "time -- prog a",
    "time -p -- prog a",
    "cat <<E$x\nE$x\nprog a\nE",
    "cat <<-${x}E\n\t${x}E\nprog a\nE",
    "cat <<E$(a b)\nE$(a b)\nprog a\nE",
    "cat <<${x}E\n$(prog a)\n${x}E",
  ])("%j runs prog", async (line) => {
    expect(await verdict(line)).toEqual([true, true]);
  });

  it.each(["cat <<E$x\nprog a\nE$x", "cat <<E$x\nprog a\nE\nE$x"])(
    "%j only holds its name",
    async (line) => {
      expect(await verdict(line)).toEqual([false, false]);
    },
  );
});
