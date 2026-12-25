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
import { ShellReadBudget, withinShellReadBudget } from "./worker-command-segments.js";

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

/** Texts made of a few pieces in a row, repeated. The same ones in every run. */
function repeatedTexts(count: number, seed = 20_251): string[] {
  const pieces = "$( ) (( )) ${ } [ ] ' \" ` a = ; # / < > | & { x: -"
    .split(" ")
    .concat([" ", "\n", "$"]);
  const next = (below: number): number => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff;
    return (seed >> 8) % below;
  };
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
    const [text] = longestRead(repeatedTexts(1_500), 1);
    const read = (count: number) => {
      const budget = new ShellReadBudget(1_000_000);
      const command = startsScripts(text!, count);
      const { factors } = withinShellReadBudget(budget, () =>
        classifyHardenedCommandRisk({ command }),
      );
      return { signs: budget.search.scripts!.signs, factors };
    };
    const [few, many, more] = [read(4), read(150), read(300)];
    expect(few.signs).toBeGreaterThan(200_000);
    expect(few.factors).not.toContain(MAY_START_ANYTHING);
    // Behind the last script that is read, a script may start anything.
    for (const { signs, factors } of [many, more]) {
      expect(signs).toBeLessThan(4_500_000);
      expect(factors).toContain(MAY_START_ANYTHING);
    }
    expect(read(4).signs).toBe(few.signs); // each line has a count of its own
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
    const [text] = longestRead(repeatedTexts(1_500), 1);
    const [few, many] = [startsScripts(text!, 4), startsScripts(text!, 150)];
    expect(classifyOmegaCommandRisk(few).factors).not.toContain("too_large_to_grade");
    expect(hasPipedCodeReadingInterpreter(few)).toBe(false);
    const { level, factors } = classifyOmegaCommandRisk(many);
    expect(factors).toContain("too_large_to_grade");
    expect(level).toBe("high");
    expect(hasPipedCodeReadingInterpreter(many)).toBe(true);
    // The next check starts anew.
    expect(classifyOmegaCommandRisk(few).factors).not.toContain("too_large_to_grade");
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

  it("runs a long ordinary script beside a rule for another program", async () => {
    const lines = Array.from(
      { length: 700 },
      (_, row) => `a${row}="\${A${row}:-$(basename "\${B:-/tmp/x}")}"`,
    );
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
  });
});
