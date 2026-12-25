/**
 * A here-document in a substitution ends at another place in one shell than in the next when its end word does not stand
 * alone on a line. The line is read in each of these ways, and the strictest answer counts.
 */
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import { lexShellLine } from "./shell-line-lexer.js";
import {
  createOmegaWorkerCommandApproval,
  type OmegaWorkerCommandApprovalPolicy,
} from "./worker-command-approval.js";

vi.setConfig({ testTimeout: 60_000 });

const decide = (command: string, policy: OmegaWorkerCommandApprovalPolicy): string =>
  createOmegaWorkerCommandApproval({ command, policy }).decision;

/** Whether the sandbox's own check refuses the line when `touch` is on its denylist. */
async function refuses(line: string): Promise<boolean> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-here-documents-")));
  try {
    const sandbox = new LocalSandbox({ mode: "local", root, commandDenylist: ["touch"] });
    return (
      (await sandbox.inspectCommand({ command: "bash", args: ["-c", line] })).refusal !== undefined
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** A here-document up to the `)` that closes its substitution, by where its text ends. */
const TEXTS: readonly [string, string][] = [
  ["the end word and the closing sign", "cat <<E\nfoo\nE)"],
  ["the same with a space between", "cat <<E\nfoo\nE )"],
  ["the end word after tabs", "cat <<-E\n\tfoo\n\tE)"],
  ["a quoted end word", "cat <<'E'\nfoo\nE)"],
  ["a word that begins with the end word", "cat <<E\nfoo\nEcho)"],
  ["a command behind the end word", "cat <<E\nfoo\nE; ls)"],
  ["a longer line before the end", "cat <<E\nEcho\nfoo)"],
  ["a line that goes on", "cat <<E\nfoo\nE\\\n)"],
  ["no end word", "cat <<E\nfoo)"],
  ["two texts, the second without its own line", "cat <<E; cat <<F\nfoo\nE\nbar\nF)"],
  ["two texts, neither with its own line", "cat <<E; cat <<F\nfoo\nE; cat\nbar\nF)"],
];
const AROUND: readonly [string, (body: string) => string][] = [
  ["a substitution", (body) => `echo $(${body}`],
  ["a quoted substitution", (body) => `echo "$(${body}"`],
  ["a process substitution", (body) => `cat <(${body}`],
  ["an assignment", (body) => `x=$(${body}`],
  ["a default value", (body) => `echo \${x:-$(${body}}`],
  ["a quoted default value", (body) => `echo "\${x:-$(${body}}"`],
  ["a sum", (body) => `echo $[ $(${body} ]`],
  ["a substitution in another", (body) => `echo $(echo $(${body})`],
];

describe.each(AROUND)("a here-document in %s", (_place, around) => {
  it.each(TEXTS)("that ends at %s leaves the command behind it to its rule", async (_end, text) => {
    for (const join of ["; ", " && ", "\n"]) {
      const line = `${around(text)}${join}touch mark`;
      expect(decide(line, { deny: ["touch"] }), line).toBe("denied");
      expect(decide(line, { allow: ["*"], deny: ["touch"] }), line).toBe("denied");
      expect(decide(line, { allow: ["cat", "echo"] }), line).not.toBe("allowed");
      expect(decide(line, { requireApprovalFor: ["touch"] }), line).toBe("requires_approval");
      expect(await refuses(line), line).toBe(true);
    }
  });
});

describe("a here-document whose text holds signs of the shell", () => {
  // The command runs in Bash 5.2, 5.1, 4 or 3.2, not in each of them.
  it.each([
    ["an apostrophe", "echo $(cat <<'E'\nit's\nE); touch mark"],
    ["a double quote", "echo $(cat <<'E'\na \"b\nE)\ntouch mark"],
    ["an apostrophe in a quoted substitution", "echo \"$(cat <<'E'\nit's\nE)\"; touch mark"],
    ["a quote behind a word like the end word", "echo $(cat <<'E'\nEcho) '\nfoo) && touch mark"],
    ["a pair of brackets", "echo $(cat <<'E'\n(x) y\nE) && touch mark"],
    ["a closing bracket", "echo $(cat <<'E'\n1) z\nE) && touch mark"],
    ["a quoted closing bracket", "echo $(cat <<'E'\n')'\nfoo) && touch mark"],
    ["the command behind the end word", "echo $(cat <<'E'\nfoo\nE touch mark)"],
    ["quotes in the lines before the end word", "echo $(cat <<'E'\nEcho) \"\nit's\nE); touch mark"],
  ])("%s", async (_sign, line) => {
    expect(decide(line, { deny: ["touch"] })).toBe("denied");
    expect(decide(line, { allow: ["cat", "echo"] })).not.toBe("allowed");
    expect(await refuses(line)).toBe(true);
  });
});

describe("a here-document that ends at its end word alone on a line", () => {
  const message = [
    "Don't stop (yet): it's \"half\" done",
    "",
    "- touch the file (and `ls` it); see $(pwd) and ${HOME}",
    "- 5\" pipes, 'quoted' names, a smile :-)",
    "- run `touch mark` && echo $x | cat > out",
  ].join("\n");
  const paired = message.replace('5"', "5-inch").replace(" a smile :-)", " (a smile)");
  it.each([
    ["a commit message", `git commit -m "$(cat <<'EOF'\n${message}\nEOF\n)"`],
    ["a commit message with tabs", `git commit -m "$(cat <<-'EOF'\n\t${message}\n\tEOF\n)"`],
    [
      "a commit message and a push",
      `git commit -m "$(cat <<'EOF'\n${message}\nEOF\n)" && git push`,
    ],
    ["a file", `git apply <<'EOF'\n${message}\nEOF`],
    ["two texts", `git commit -m "$(cat <<'A'\n${paired}\nA\n)" -m "$(cat <<'B'\n${paired}\nB\n)"`],
  ])("is text: %s", async (_name, line) => {
    expect(decide(line, { deny: ["touch"] })).toBe("allowed");
    expect(decide(line, { allow: ["git *", "cat"] })).toBe("allowed");
    expect(decide(line, { requireApprovalFor: ["touch"] })).toBe("allowed");
    expect(await refuses(line)).toBe(false);
  });

  it("is text in a group, where only its own line ends it", async () => {
    const line = "(cat <<'E'\nfoo\nE)\ntouch mark\nE\n)";
    expect(decide(line, { deny: ["touch"] })).toBe("allowed");
    expect(await refuses(line)).toBe(false);
  });
});

it("a line with more here-documents than are searched is not allowed", () => {
  const line = `echo $(${"cat <<E; ".repeat(4_000)}\n${"Echo\n".repeat(4_000)}); touch mark`;
  expect(lexShellLine(line).unread).toBe(true);
  expect(decide(line, { deny: ["touch"] })).not.toBe("allowed");
  expect(decide(line, { allow: ["cat", "echo"] })).not.toBe("allowed");
});

describe("a closing bracket in a text whose end word stands alone further on", () => {
  // Bash 3.2 ends the text at the bracket, every other shell at the end word: the rules that stop a command read it both ways.
  const LINES: readonly [string, string][] = [
    ["in a substitution", "echo $(cat <<'E'\n1) ; touch mark\nE\n)"],
    ["on the next line", "x=$(cat <<E\na) b\ntouch mark\nE\n)"],
    ["in a process substitution", "cat <(cat <<-'E'\n\t:) && touch mark\n\tE\n)"],
    [
      "behind a quote that the text closes",
      'echo "$(cat <<\'E\'\n1) first"; touch mark; echo "\nE\n)"',
    ],
    ["in a default value", "echo ${x:-$(cat <<'E'\n1) }; touch mark\nE\n)}"],
    ["behind quoted brackets", "echo $(cat <<'E'\n')' \")\" `)` \\) (x) y) ; touch mark\nE\n)"],
    ["behind backticks", "echo $(cat <<'E'\n`a) '` ) ; touch mark\nE\n)"],
    ["behind an apostrophe in a remark", "echo $(cat <<'E'\n# it's\n1) ; touch mark\nE\n)"],
    ["in the script of another shell", "bash -c 'echo $(cat <<E\n1) ; touch mark\nE\n)'"],
  ];

  it.each(LINES)(
    "leaves the command behind it to a rule that stops it: %s",
    async (_name, line) => {
      expect(decide(line, { deny: ["touch"] })).toBe("denied");
      expect(decide(line, { allow: ["*"], deny: ["touch"] })).toBe("denied");
      expect(decide(line, { requireApprovalFor: ["touch"] })).toBe("requires_approval");
      expect(await refuses(line)).toBe(true);
    },
  );

  it("reads a brace in the text of a default value in both ways", () => {
    const line = "echo ${x:-$(cat <<'E'\n{ ) $(touch mark)\nE\n)}";
    expect(decide(line, { deny: ["touch"] })).toBe("denied");
    expect(decide(line, { requireApprovalFor: ["touch"] })).toBe("requires_approval");
  });

  it("does not hold up a long script without the command", async () => {
    expect(await refuses(`${"echo a; ".repeat(1_600)}x=$(cat <<E\n) a\nE\n)`)).toBe(false);
  });

  it.each(LINES)("adds no question for a policy without such a rule: %s", async (_name, line) => {
    expect(decide(line, {})).toBe("allowed");
    expect(decide(line, { allow: ["*"] })).toBe("allowed");
    if (!line.includes("${")) expect(decide(line, { deny: ["rm"] })).toBe("allowed");
    if (!/^bash|^x=|\$\{/.test(line))
      expect(decide(line, { allow: ["cat", "echo"] })).toBe("allowed");
  });

  it.each([
    ["a list", "1) first\n2) second"],
    ["a smile", "Thanks :) and don't stop"],
    ["a branch of a case", "case $x in\n  a) echo ok ;;\nesac"],
    ["a remark", "# Title (draft)\n\n- a) b)"],
  ])("leaves a commit message as it is: %s", async (_name, text) => {
    const line = `git commit -m "$(cat <<'EOF'\n${text}\nEOF\n)" && git status`;
    expect(decide(line, { deny: ["touch", "rm"] })).toBe("allowed");
    expect(decide(line, { allow: ["git *", "cat"], deny: ["touch"] })).toBe("allowed");
    expect(decide(line, { requireApprovalFor: ["git push"] })).toBe("allowed");
    expect(await refuses(line)).toBe(false);
  });

  it.each([
    ["an assignment alone", "allowed", "x=$(cat <<E\n1) z\nE\n)"],
    [
      "an assignment alone in the script of another shell",
      "allowed",
      "bash -c 'x=$(cat <<E\n1) z\nE\n)'",
    ],
    ["a substitution without an end", "requires_approval", "echo $(cat <<E\na\n)\necho b\nE\n"],
  ])("is not covered by an allow list: %s", (_name, behindOtherRules, line) => {
    expect(decide(line, { allow: ["cat", "echo"] })).toBe("denied");
    expect(decide(line, { allow: ["*"] })).toBe("allowed");
    expect(decide(line, { deny: ["rm"] })).toBe(behindOtherRules);
    expect(decide(line, {})).toBe("allowed");
  });

  it.each([
    ["an assignment whose text has no such bracket", "x=$(cat <<E\n(a) z\nE\n)"],
    ["an assignment beside a command", "echo a; x=$(cat <<E\n1) z\nE\n)"],
  ])("is covered by an allow list: %s", (_name, line) => {
    expect(decide(line, { allow: ["cat", "echo"] })).toBe("allowed");
  });
});

describe("a `${…}` or a sum that holds the closing bracket of the part around it", () => {
  // Bash 3.2 ends a `$(…)` at that bracket, and every Bash a `$((…))`: the rules that stop a command read it both ways.
  const PARTS: readonly [string, string, string][] = [
    ["a default value", "echo ${x:-a)", "})"],
    ["a value that is cut", "echo ${x#a)", "})"],
    ["a value that is replaced", "echo ${x/a)", "})"],
    ["a length", "echo ${#x)", "})"],
    ["a value without a name", "${)", "})"],
    ["a default value with quotes", "echo ${x:-'(' \")\" \\) b)", "})"],
    ["a default value with a substitution", "echo ${x:-$(echo a) (b) c)", "})"],
    ["a default value with another in it", "echo ${x:-${y} a)", "})"],
    ["a default value with a here-document", "echo ${x:-cat <<E\nE)", "})"],
    ["a sum of the older form", "echo $[ 1)", "])"],
    ["a sum", "echo $((${x:-a) ))", "}"],
    ["a sum with a sign before it", "echo $(( 1 + ${x:-a) ))", "}"],
  ];
  const PLACES: readonly [string, (body: string) => string][] = [
    ["a substitution", (body) => `echo $(${body}`],
    ["a process substitution", (body) => `cat <(${body}`],
    ["a substitution in another", (body) => `echo $(echo $(${body})`],
    ["an assignment", (body) => `x=$(${body}`],
    ["the script of another shell", (body) => `bash -c 'echo $(${body.replaceAll("'", "'\\''")}'`],
  ];

  describe.each(PLACES)("in %s", (_place, around) => {
    it.each(PARTS)("leaves the command behind it to its rule: %s", async (_name, part, end) => {
      for (const between of ["\ntouch mark\n", "; touch mark; echo ", " && touch mark # "]) {
        const line = around(`${part}${between}${end}`);
        expect(decide(line, { deny: ["touch"] }), line).toBe("denied");
        expect(decide(line, { allow: ["*"], deny: ["touch"] }), line).toBe("denied");
        expect(decide(line, { requireApprovalFor: ["touch"] }), line).toBe("requires_approval");
        expect(await refuses(line), line).toBe(true);
      }
    });
  });

  it.each(PARTS)("adds no question for a policy without such a rule: %s", (name, part, end) => {
    const line = `echo $(${part}\ntouch mark\n${end}`;
    for (const policy of [{}, { allow: ["*"] }]) expect(decide(line, policy)).toBe("allowed");
    if (name.startsWith("a sum")) return;
    for (const policy of [{ deny: ["rm"] }, { requireApprovalFor: ["rm"] }])
      expect(decide(line, policy)).toBe("allowed");
  });

  it("reads a sum outside a substitution, a test and a quoted part in the same way", async () => {
    for (const line of [
      "echo $(echo $((${x:-a) ))\ntouch mark\n: })))",
      "echo $(echo $(($[1) ))\ntouch mark\n: ])))",
      "echo $(echo $((${x:-$[1) ))\ntouch mark\n: ]})))",
      "echo $((${x:-a) ))\ntouch mark\n}",
      'echo "$(echo ${x:-a)"\ntouch mark\n: "})"',
      "x=$([[ a == ${x:-cat <<\\E; touch mark\n E)\ntouch mark\nE\n)} ]])",
    ]) {
      expect(decide(line, { allow: ["*"], deny: ["touch"] }), line).toBe("denied");
      expect(await refuses(line), line).toBe(true);
    }
  });

  it.each([
    ["row of open values", `${"$(echo ${v:-) ".repeat(18_000)}}; touch mark`],
    ["row of values cut at a parenthesis", `echo $(echo ${"${v%%(*} ".repeat(6_000)}); touch mark`],
  ])("reads each place once in a long %s", (_, line) => {
    const started = Date.now();
    expect(decide(line, { deny: ["touch"] })).toBe("denied");
    expect(Date.now() - started).toBeLessThan(30_000);
  });

  it.each([
    ["a value that closes on the same line", "echo $(echo ${x:-a}); ls"],
    ["a bracket in a value, with nothing to stop behind it", "echo $(echo ${v%%)*}) && ls"],
    ["a bracket and a sign that are replaced", "echo $(echo ${v/);/,}); ls"],
    ["the same inside double quotes", 'echo "$(echo "${x%)}; touch mark")"; ls'],
    ["brackets that belong together", "echo $(echo ${x:-(touch mark)}); ls"],
    ["a sum of the older form", "echo $(echo $[ (1 + 2) * 3 ]); ls"],
    ["a sum with a value", "echo $(( (${x:-1} + 2) * 3 )); ls"],
    ["one more level", 'echo $(echo $(echo ${x:-$(echo a)} "touch mark")); ls'],
    ["a value outside a substitution", "echo ${x:-a) touch mark}; ls"],
    ["a line of values", "name=${f%)}; ext=${f##*(}; echo $name"],
  ])("leaves an ordinary line as it is: %s", async (_name, line) => {
    expect(decide(line, { deny: ["touch"] })).toBe("allowed");
    expect(decide(line, { requireApprovalFor: ["touch"] })).toBe("allowed");
    expect(decide(line, { allow: ["echo", "ls"] })).toBe("allowed");
    expect(await refuses(line)).toBe(false);
  });

  it.each(["x=$(echo ${v:-a})", 'x=$(echo "${v%)*}")'])(
    "asks nothing about a line of values alone: %s",
    (line) => {
      for (const policy of [{}, { allow: ["echo"] }, { deny: ["touch"] }])
        expect(decide(line, policy)).toBe("allowed");
    },
  );
});
