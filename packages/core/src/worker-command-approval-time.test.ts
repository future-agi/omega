import { describe, expect, it } from "vitest";
import {
  classifyHardenedCommandRisk,
  hasPipedCodeReadingInterpreter,
} from "./sandbox-command-risk.js";
import { LocalSandbox } from "./sandbox.js";
import { lexShellLine } from "./shell-line-lexer.js";
import {
  classifyOmegaCommandRisk,
  createOmegaWorkerCommandApproval,
} from "./worker-command-approval.js";
import {
  ShellReadBudget,
  omegaShellCommandWordDetails,
  withNamesAsWritten,
  withStartedLine,
  withinShellReadBudget,
} from "./worker-command-segments.js";

const POLICY = { deny: ["tool"], requireApprovalFor: ["other"] };
const approve = (command: string): unknown =>
  createOmegaWorkerCommandApproval({ command, policy: POLICY });

/** The best of three runs, in milliseconds: a busy machine disturbs one, not all. */
function timeOf(command: string, check: (command: string) => unknown = approve): number {
  let best = Number.POSITIVE_INFINITY;
  for (let run = 0; run < 3 && best > 200; run += 1) {
    const start = performance.now();
    check(command);
    best = Math.min(best, performance.now() - start);
  }
  return best;
}

/** Numbers below the one asked for, the same ones in every run. */
function numbers(seed: number): (below: number) => number {
  return (below) => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff;
    return (seed >> 8) % below;
  };
}

/** Texts made of a few pieces in a row, repeated. The same ones in every run. */
function repeatedTexts(count: number, seed = 20_251): string[] {
  const pieces = "$( ) (( )) ${ } [ ] ' \" ` a = ; # / < > | & { x: -"
    .split(" ")
    .concat([" ", "\n", "$"]);
  const next = numbers(seed);
  return Array.from({ length: count }, () => {
    const unit = Array.from({ length: 1 + next(8) }, () => pieces[next(pieces.length)]).join("");
    return unit.repeat(8 + next(60));
  });
}

/** The few of many texts that the reader looks through the most signs for. */
function longestRead(texts: readonly string[], count: number): string[] {
  const signs = (text: string): number => {
    const search = { signs: 0 };
    lexShellLine(text, false, false, undefined, search);
    return search.signs;
  };
  return texts
    .map((text) => ({ text, signs: signs(`${text} 0`) }))
    .sort((a, b) => b.signs - a.signs)
    .slice(0, count)
    .map(({ text }) => text);
}

const MAY_START_ANYTHING = "remote_code_execution";
const factorsOf = (command: string): readonly string[] =>
  classifyHardenedCommandRisk({ command }).factors;

/** A line that starts a shell `count` times, each time with `text` and another number behind it, so no two scripts are the same. */
function startsScripts(text: string, count: number, quote = "'"): string {
  const inner = quote === "'" ? text.replaceAll("'", "'\\''") : text.replace(/[\\"$`]/g, "\\$&");
  const one = (_: unknown, i: number): string => `bash -c ${quote}${inner} ${i}${quote}`;
  return Array.from({ length: count }, one).join("; ");
}

describe("the time the command check takes", () => {
  it("stays short on repeated text, whatever it is made of", () => {
    const slow = repeatedTexts(600).filter((text) => timeOf(text) > 1_500);
    expect(slow).toEqual([]);
  }, 120_000);

  it("stays short on a long word with many braces", () => {
    const words = [1, 2, 3, 4, 5, 6].map((seed) => {
      const next = numbers(seed);
      return Array.from({ length: 3_000 }, () => "{{,"[next(3)]).join("");
    });
    expect(words.filter((word) => timeOf(`echo ${word}`) > 1_500)).toEqual([]);
    expect(approve(`echo ${"{a,b}".repeat(8)}`)).toMatchObject({ decision: "allowed" });
    expect(approve(`tool ${"{a,b}".repeat(20)}`)).toMatchObject({ decision: "denied" });
  }, 120_000);

  it("allows a line that writes a list of JSON objects to a file", () => {
    const row = (_: unknown, id: number) =>
      `{"id":${id},"name":"n${id}","on":true,"tags":["a","b"]}`;
    const list = Array.from({ length: 60 }, row).join(",");
    for (const command of [`echo '[${list}]' > data.json`, `printf '%s' '${list}' | jq .`]) {
      expect(approve(command)).toMatchObject({ decision: "allowed" });
    }
  });

  it("looks through a line with many shells in it in even time", async () => {
    const sandbox = new LocalSandbox({
      mode: "local",
      root: process.cwd(),
      commandDenylist: ["tool"],
    });
    const line = `echo ${"!(bash -c '".repeat(1_400)}`;
    const start = performance.now();
    await sandbox.inspectCommand({ command: "bash", args: ["-c", line] });
    expect(performance.now() - start).toBeLessThan(6_000);
  }, 120_000);

  it("reads the same text once in each way", () => {
    const line = 'echo "${a:-$(b "${c:-d}")}" $((1 + 2))';
    const search = { signs: 0 };
    const read = (plainSh: boolean) => lexShellLine(line, plainSh, false, undefined, search);
    const first = read(false);
    const { signs } = search;
    expect(signs).toBeGreaterThan(0);
    expect(read(false)).toBe(first);
    expect(search.signs).toBe(signs);
    expect(read(true)).not.toBe(first);
    expect(lexShellLine(line)).toEqual(first);
  });

  it("reads the commands of a line once in a judgement", () => {
    const line = "env a b; c d";
    const read = () => omegaShellCommandWordDetails(line);
    const inOne = <T>(judge: () => T): T =>
      withinShellReadBudget(new ShellReadBudget(line.length), judge);
    const [first, second, started, asWritten] = inOne(() => [
      read(),
      read(),
      withStartedLine(read),
      withNamesAsWritten(read),
    ]);
    expect(second).toBe(first);
    // Where a line is read by other rules, it is read anew.
    expect(started).not.toBe(first);
    expect(asWritten).not.toBe(first);
    expect(inOne(read)).not.toBe(first);
    expect(read()).toEqual(first);
  });

  it("does not grow with the number of scripts in a line", async () => {
    const sandbox = new LocalSandbox({
      mode: "local",
      root: process.cwd(),
      commandApproval: { allow: ["*"], deny: ["tool"] },
    });
    for (const seed of [43, 283, 3_396]) {
      const [text] = longestRead(repeatedTexts(600, seed), 1);
      expect(timeOf(startsScripts(text!, 100), factorsOf)).toBeLessThan(2_500);
      const start = performance.now();
      await sandbox.inspectCommand({
        command: "bash",
        args: ["-c", startsScripts(`${text} $X`, 100, '"')],
      });
      expect(performance.now() - start).toBeLessThan(6_000);
    }
  }, 180_000);

  it("has one count for all scripts of a line", () => {
    const read = (text: string, count: number) => {
      const budget = new ShellReadBudget(1_000_000);
      const command = startsScripts(text, count);
      const { factors } = withinShellReadBudget(budget, () =>
        classifyHardenedCommandRisk({ command }),
      );
      return { signs: budget.search.scripts!.signs, starts: factors.includes(MAY_START_ANYTHING) };
    };
    const text = longestRead(repeatedTexts(1_500), 100).find((each) => {
      const { signs, starts } = read(each, 1);
      return signs > 100_000 && !starts;
    })!;
    expect(read(text, 2)).toMatchObject({ starts: false });
    // Behind the last script that is read, a script may start anything.
    for (const { signs, starts } of [read(text, 150), read(text, 300)]) {
      expect(signs).toBeLessThan(4_500_000);
      expect(starts).toBe(true);
    }
    expect(read(text, 2)).toMatchObject({ starts: false }); // each line has a count of its own
  }, 180_000);

  it("does not grow with the number of scripts for a check that is made on its own", () => {
    for (const seed of [43, 283]) {
      const [text] = longestRead(repeatedTexts(600, seed), 1);
      const line = startsScripts(text!, 100);
      expect(timeOf(line, classifyOmegaCommandRisk)).toBeLessThan(2_500);
      expect(timeOf(line, hasPipedCodeReadingInterpreter)).toBeLessThan(2_500);
    }
  }, 180_000);

  it("counts all scripts of a line together for a check that is made on its own", () => {
    const tooLarge = (line: string) =>
      classifyOmegaCommandRisk(line).factors.includes("too_large_to_grade");
    const text = longestRead(repeatedTexts(1_500), 100).find(
      (each) => tooLarge(startsScripts(each, 300)) && !tooLarge(startsScripts(each, 4)),
    );
    expect(text).toBeDefined();
    const [few, many] = [startsScripts(text!, 4), startsScripts(text!, 300)];
    expect(classifyOmegaCommandRisk(many).level).toBe("high");
    expect(hasPipedCodeReadingInterpreter(many)).toBe(true);
    // The next check starts anew.
    expect(tooLarge(few)).toBe(false);
    expect(hasPipedCodeReadingInterpreter(few)).toBe(false);
  }, 180_000);

  it("leaves the answer to a long ordinary line as it is", () => {
    const table = Array.from(
      { length: 900 },
      (_, row) => `{"id": ${row}, "name": "\${USER}", "sum": $((${row} + 1))}`,
    );
    for (const command of [
      `cat <<E > a.json\n[${table.join(",\n")}]\nE`,
      Array.from(
        { length: 400 },
        (_, row) => `x${row}="\${y:-$(echo ${row})}"; echo $((x${row} + 1))`,
      ).join("\n"),
    ]) {
      expect(createOmegaWorkerCommandApproval({ command, policy: POLICY }).decision).toBe(
        "allowed",
      );
    }
  });

  it.each([
    ["default values", (row: number) => `a${row}="\${A${row}:-$(basename "\${B:-/tmp/x}")}"`],
    ["sums", (row: number) => `x${row}=$((x${row} + ${row} * (y + 1)))`],
    [
      "quoted sums",
      (row: number) => `echo "\${t[${row}]:-0}: $(( \${t[${row}]:-0} / (\${n:-1}) ))"`,
    ],
  ])(
    "runs a long ordinary script of %s beside a rule for another program",
    async (_name, line) => {
      const lines = Array.from({ length: 1_400 }, (_, row) => line(row));
      const sandbox = new LocalSandbox({
        mode: "local",
        root: process.cwd(),
        commandApproval: { allow: ["*"], deny: ["tool"] },
      });
      const { refusal } = await sandbox.inspectCommand({
        command: "bash",
        args: ["-c", lines.join("\n")],
      });
      expect(refusal).toBeUndefined();
    },
    60_000,
  );
});
