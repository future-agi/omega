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
    expect(await check('declare x=a; cat "in.txt$x"', {}, "dash")).toBe("clean");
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
