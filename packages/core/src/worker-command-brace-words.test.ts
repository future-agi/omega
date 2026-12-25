/** The words that the braces of a command make, as the rating of a command reads them. */
import { describe, expect, it } from "vitest";
import {
  createOmegaWorkerCommandApproval,
  type OmegaWorkerCommandApprovalPolicy,
} from "./worker-command-approval.js";
import {
  omegaShellCommandWordDetails,
  ShellReadBudget,
  withinShellReadBudget,
} from "./worker-command-segments.js";

function wordsOf(line: string) {
  const [command] = omegaShellCommandWordDetails(line).commands;
  return { texts: command!.texts.slice(1), literals: command!.literals.slice(1) };
}

describe("the words of a brace group", () => {
  it.each([
    ["x{,y}{1,2}", ["x1", "x2", "xy1", "xy2"]],
    ["{a,{b,c}d}e", ["ae", "bde", "cde"]],
    ["{a,b}{c,{d,e}}", ["ac", "ad", "ae", "bc", "bd", "be"]],
    ["{a{b,c}}", ["{ab}", "{ac}"]],
    ["{a,b", ["{a,b"]],
    ["{a{b,c},d", ["{ab,d", "{ac,d"]],
    ["a}{b,c}", ["a}b", "a}c"]],
    ["{b,c}}", ["b}", "c}"]],
    ["{}{b,c}", ["{}b", "{}c"]],
    ['{"a,b",c}', ["a,b", "c"]],
    ["{'{',c}", ["{", "c"]],
  ])("%s", (word, words) => {
    expect(wordsOf(`echo ${word}`)).toEqual({ texts: words, literals: words });
  });

  it.each(["{a..c}", "{b,{a..c}}", "{a..{b,c}}", "{{a,b}..c}", "x{1..{2,3}}", "{{1,2}..{3,4}}"])(
    "%s has a sequence in it, so its words are not known",
    (word) => {
      expect(wordsOf(`echo ${word}`)).toEqual({ texts: [word], literals: [undefined] });
    },
  );

  it("are each written once", () => {
    const line = `echo ${Array.from({ length: 5 }, (_, group) => `{${`${group}`.repeat(200)},y}`).join("")}`;
    const budget = new ShellReadBudget(line.length);
    const { texts } = withinShellReadBudget(budget, () => wordsOf(line));
    expect(texts).toHaveLength(32);
    const written = texts.reduce((sum, text) => sum + text.length, 0);
    expect(budget.spent).toBeLessThanOrEqual(written + 5 * line.length);
  });

  it("are found in one pass, however deep the braces are", () => {
    const line = `echo ${"{".repeat(2_000)}{a,b}${"}".repeat(2_000)}`;
    const budget = new ShellReadBudget(line.length);
    const { texts } = withinShellReadBudget(budget, () => wordsOf(line));
    expect(texts.map((text) => text.length)).toEqual([4_001, 4_001]);
    expect(budget.spent).toBeLessThanOrEqual(8 * line.length);
  });

  it("are written out for 250 file names, and for 32 long words", () => {
    const names = Array.from({ length: 250 }, (_, k) => `components/button-${k}.ts`);
    expect(wordsOf(`echo src/{${names.join(",")}}`).literals).toEqual(
      names.map((name) => `src/${name}`),
    );
    const long = Array.from({ length: 32 }, (_, k) => `${k}`.repeat(9_000));
    expect(wordsOf(`echo {${long.join(",")}}`).literals).toEqual(long);
  });

  it("stay one word that may be any word, past 32 of them that make a long text, or past 256", () => {
    for (const word of [
      `{${Array.from({ length: 33 }, (_, k) => `${k}`.repeat(9_000)).join(",")}}`,
      `{${Array.from({ length: 257 }, (_, k) => k).join(",")}}`,
    ])
      expect(wordsOf(`echo ${word}`)).toEqual({ texts: [word], literals: [undefined] });
  });
});

describe("data with braces in quotes", () => {
  const policy: OmegaWorkerCommandApprovalPolicy = {
    autoApproveMaxRisk: "moderate",
    requireApprovalFor: ["git push", "rm -rf"],
  };
  const data = (objects: number, fields: number, length: number) =>
    JSON.stringify(
      Array.from({ length: objects }, (_, k) =>
        Object.fromEntries(
          Array.from({ length: fields }, (_, j) => [
            `f${j}`,
            j > 0
              ? `v${k}`
              : Array.from({ length: length / objects / 6 }, (_, i) => `w${i % 90}${k}`).join(" "),
          ]),
        ),
      ),
    );

  it.each([
    [4, 2],
    [5, 2],
    [3, 3],
    [6, 2],
    [8, 2],
    [5, 3],
    [3, 6],
    [40, 4],
  ])(
    "%i objects of %i fields: allowed, and read within the same bound at each length",
    (objects, fields) => {
      for (const length of [250, 1_000, 4_000, 16_000]) {
        const command = `echo '${data(objects, fields, length)}' > data.json`;
        const budget = new ShellReadBudget(command.length);
        const { decision, riskFactors } = withinShellReadBudget(budget, () =>
          createOmegaWorkerCommandApproval({ command, policy }),
        );
        expect({ length, decision, riskFactors }).toEqual({
          length,
          decision: "allowed",
          riskFactors: [],
        });
        expect(budget.spent, `${length}`).toBeLessThan(60 * command.length + 150_000);
      }
    },
    60_000,
  );

  it("hides no command in one of its words", () => {
    const letters = [..."abcdefghijklmno"];
    const choice = (count: number) => `{${letters.slice(0, count).join(",")}}`;
    const fillings: readonly (readonly [number, number, number])[] = [
      [2, 2, 40],
      [6, 6, 1_700],
      [6, 6, 1_900],
      [11, 3, 2_100],
      [8, 8, 1_200],
      [15, 15, 290],
      [15, 15, 400],
    ];
    for (const [first, second, length] of fillings) {
      const filling = `${choice(first)}${choice(second)}${"x".repeat(length)}`;
      for (const line of [
        `{omega,deploy,--yes,${filling}}`,
        `{{x,o}mega,dep{loy,},--yes,${filling}}`,
        `{om?ga,d[e]ploy,--yes,${filling}}`,
        `{o"me"ga,de\\ploy,--yes,${filling}}`,
        `{node,dist,de$1pl$1oy,--yes,${filling}}`,
        `npx {omega,deploy,--yes,${filling}}`,
        `bash -c '{omega,deploy,--yes,${filling}}'`,
        `ssh host '{omega,deploy,--yes,${filling}}'`,
        `eval {omega,deploy,--yes,${filling}}`,
        `echo a | {xargs,omega,${filling}}`,
        `o=omega; {$o,deploy,--yes,${filling}}`,
        `omega {--env-file,x,deploy,${filling}}`,
        `omega {deploy,${filling}}`,
        `echo $({omega,deploy,${filling}})`,
      ])
        expect(
          createOmegaWorkerCommandApproval({ command: line, policy }).decision,
          `${first} ${second} ${length} ${line.slice(0, 40)}`,
        ).toBe("requires_approval");
    }
  }, 60_000);

  it("hides no command beside long texts in quotes in the same word", () => {
    const texts = Array.from({ length: 35 }, (_, k) => `'${`word ${k} `.repeat(300)}'`).join(",");
    for (const words of ["omega,deploy", "node,dist,de$1pl$1oy", "omega,de$!plo$@y"])
      expect(
        createOmegaWorkerCommandApproval({ command: `{${words},${texts}}`, policy }).decision,
        words,
      ).toBe("requires_approval");
  });

  it("hides no command beside it", () => {
    for (const command of ["git push", "omega deploy --yes", "o=omega; $o d?ploy"])
      for (const length of [250, 4_000])
        for (const line of [
          `${command}; echo '${data(8, 2, length)}'`,
          `echo '${data(8, 2, length)}'\n${command}`,
          `bash -c 'echo "${data(8, 2, length).replaceAll('"', "")}"; ${command}'`,
        ])
          expect(
            createOmegaWorkerCommandApproval({ command: line, policy }).decision,
            line.slice(0, 60),
          ).toBe("requires_approval");
  }, 60_000);
});
