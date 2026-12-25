/**
 * Shells do not agree on where some parts of a line end. The approval reads such a line in each way: a command behind the
 * part is judged by its own rule, whichever shell runs the line.
 */
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import { lexShellLine } from "./shell-line-lexer.js";
import {
  createOmegaWorkerCommandApproval,
  type OmegaWorkerCommandApprovalPolicy,
} from "./worker-command-approval.js";

const decide = (command: string, policy: OmegaWorkerCommandApprovalPolicy): string =>
  createOmegaWorkerCommandApproval({ command, policy }).decision;

let root = "";
beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-line-ends-")));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("a command behind a part of the line", () => {
  const parts = [
    'echo "$[ $(echo "$[1+1]") ]"',
    "echo $[1+$']']",
    "echo <(echo $[1+']'])",
    "echo $((1+'))'))",
    "((1+'))'))",
    `(("'))'(1)"))`,
    'echo $((("))")))',
    "echo ${x:-{a}",
    'echo "${x:-{a}"',
    '[[ a == ${x:-\\) "`echo "{"`"} ]]',
    "x=$[${x:-$((\"${x:-$[$'`']}\"))}]",
    'echo "$({ case a in a) ls;; esac; })"',
  ];
  it.each(parts)("is judged by its own rule, case %#", async (part) => {
    const line = `${part}\ntouch mark`;
    expect(decide(line, { deny: ["touch"] })).toBe("denied");
    expect(decide(line, { allow: ["*"], deny: ["touch"] })).toBe("denied");
    expect(decide(line, { allow: ["echo *", "ls"] })).toBe("denied");
    expect(decide(line, { allow: ["*"], requireApprovalFor: ["touch"] })).toBe("requires_approval");
    expect(
      decide(`bash -c '${line.replaceAll("'", "'\\''")}'`, { allow: ["*"], deny: ["touch"] }),
    ).toBe("denied");
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      env: { HOME: root, PATH: "/usr/bin:/bin" },
      commandApproval: { allow: ["*"], deny: ["touch"] },
    });
    await expect(sandbox.run({ command: "bash", args: ["-c", line] })).rejects.toThrow();
    expect(existsSync(path.join(root, "mark"))).toBe(false);
  });

  it.each([
    ["has no $[ ]", "echo $[cat <<E\nE\ntouch mark\nE\n]"],
    ["has no $[ ], in one line", "echo $['1; touch mark #']; touch mark]"],
    ["has no (( ))", "((echo a\ntouch mark))\necho b"],
    ["gives a quote in quotes no meaning", 'x="${x:-cat <<E\nit\'s\n}"\ntouch mark'],
    ["has <( ) in a ${ }", "echo ${x:-<(echo a\ntouch mark)}"],
    ["ends a here-document at the word as written", "cat <<$E\na\n$E\ntouch mark"],
    ["ends a sum only at )) ", "echo $((cat <<E\nE) 1\nE))\ntouch mark"],
    ["has no (( )), with a command in it", "((touch mark))"],
    ["hides a sign in quotes in a ${ }", "echo ${x:-'$(' `cat <<\\E; touch mark\nE`}"],
    ["goes on behind a list it cannot read", 'a=(("b)\ntouch mark'],
    ["reads a here-document in a sum as commands", 'echo $(((cat <<"E"\nit\'s\nE\ntouch mark)))'],
    ["has no [[ ]] and goes on in the next line", "[[ a == b\ntouch mark"],
    [
      "reads the text of a here-document with what it holds",
      'echo $(cat <<E\n"$(cat <<E\na\nE\n)"\nE\n)\ntouch mark',
    ],
    ["has no [[ ]]", "[[ a == $['1'\ntouch mark] ]]"],
    ["gives a quote in a sum no meaning", "((a'b\n)); touch mark"],
    [
      "joins a line of a here-document that ends with a backslash to the next",
      "cat <<E\nfoo\\\nE\necho '\nE\ntouch mark #'",
    ],
    ["takes a (( )) over two lines for a sum", "((1<<2\n+1)); touch mark"],
    ["finds the end word in two such lines", "cat <<EF\nE\\\nF\ntouch mark\nEF"],
    [
      "ends the first of two here-documents at the bracket",
      "x=$(cat <<E <<E\nit's\nE); touch mark",
    ],
    [
      "ends it there, with a line that is joined to the next",
      'x="$(cat <<E <<EF\n\tE\\\n\'\n\nEF;)" | touch mark',
    ],
    ["gives no text to the second one", "x=$(<< EF <<EF\nE\\)\nEF ) | touch mark\nEF\n"],
    ["gives a $[ in a sum no meaning", "(($[cat <<E\n1\n E))\ntouch mark\nE\n)]))"],
    ["has no [[ ]], with a comment behind it", "[[ a = b\n# c\ntouch mark"],
    ["reads a (( )) that is no sum once more", "(($[$(cat <<E\ntouch mark\nE\n))]))"],
  ])("is judged where the shell %s", (_shell, line) => {
    expect(decide(line, { deny: ["touch"] })).toBe("denied");
    expect(decide(line, { allow: ["*"], deny: ["touch"] })).toBe("denied");
    expect(decide(line, { allow: ["*"], requireApprovalFor: ["touch"] })).toBe("requires_approval");
  });
});

describe("a line that reads the same in each way", () => {
  it.each([
    'curl -d "{\n \\"a\\": \\"${X:-{}}\\"\n}" x',
    'echo "${X:-{}}\nb"',
    'echo "$(git log -1)\nsecond line"',
    'git commit -m "first line\n\nsays touch mark"',
    'for i in 1 2; do\n  echo "$((i + (2 * 3)))"\ndone',
    'for ((i = 0; i < 3; i++)); do echo "$i"; done',
    'echo $[(1 + 2) * 3] $[a > b] $[a && b]\necho "${x[1]}"',
    'if (( a > (1 + 2) )); then\n  echo "${x//\\"/}"\nfi',
    "((a = $(echo 1; echo 2)))\necho $((1 << 3))",
    "while { case $x in a) echo b;; esac; }; do echo c; done",
    "( (echo a); (echo b) )\necho c",
    "cat <<E\na \\\\\nE\necho 'touch mark'",
    'Write-Host "Home $($x)`n"',
    'Write-Host "Year $((Get-Date).Year)`t${env:HOME}`n"\nWrite-Host "it`\'s done"',
    `text='it is "half" done :-) ]'; echo "\${x:-$text}"\necho c`,
    '(( "$x" > 1 )) && (( ${#a[@]} > 0 )) && (( x / y )); (( a <(b + c) ))\necho a',
    "MSG=$(cat <<'EOF'\nfix: don't (yet)\n\n1) touch mark, it's \"half\" done :-)\nEOF\n)\ngit commit -m \"$MSG\"",
  ])("is allowed as before, case %#", (line) => {
    expect(decide(line, { allow: ["*"], deny: ["touch"] })).toBe("allowed");
    expect(decide(line, { deny: ["touch"] })).toBe("allowed");
  });

  it.each([
    "echo $[(1 + 2) * 3] $[a > b] $[a && b]",
    "((a = $(echo 1; echo 2)))\necho a",
    "if [[ -f a ]]; then echo $[ '1' + 1 ]; fi",
    'for ((i = 0; i < 3; i++)); do echo "$i"; done',
    'echo "${X:-{}}"; echo "${X:-it\'s}"',
  ])("stays in its allow list, case %#", (line) => {
    expect(decide(line, { allow: ["echo *"] })).toBe("allowed");
  });
});

it("reads a line as the sandbox's own check does when no other way is asked for", () => {
  const line = 'echo "$[ $(echo "$[1+1]") ]"; ls';
  expect(lexShellLine(line)).toEqual(lexShellLine(line, "simple"));
  expect(lexShellLine(line, "bash").differs).toBe(true);
  expect(lexShellLine("echo ${x:-a} $[1+1] $((1+1)); ls", "bash").differs).toBe(false);
});

it("refuses a line that ends inside a part, and says what to do", () => {
  const line = 'echo "${x:-$[$[\ntouch mark';
  const denied = createOmegaWorkerCommandApproval({
    command: line,
    policy: { allow: ["*"], deny: ["touch"] },
  });
  expect(denied.decision).toBe("denied");
  expect(denied.reasons).toContain('matched deny rule "touch"');
  const unlisted = createOmegaWorkerCommandApproval({
    command: line,
    policy: { allow: ["echo *"] },
  });
  expect(unlisted.reasons.join()).toContain("save it as a script file");
  expect(decide(line, { allow: ["*"], requireApprovalFor: ["touch"] })).toBe("requires_approval");
  expect(decide(line, { allow: ["echo *"] })).toBe("denied");
  expect(decide(line, { allow: ["echo *"], defaultDecision: "requires_approval" })).toBe(
    "requires_approval",
  );
  expect(decide(line, { allow: ["*"] })).toBe("allowed");
});

it("reads the script of a nested shell in each way too, also where quotes join it", () => {
  const line = `bash -c "echo \\$"'[1+"]"]\ntouch mark'`;
  expect(decide(line, { allow: ["*"], deny: ["touch"] })).toBe("denied");
  expect(decide(line, { allow: ["*"], requireApprovalFor: ["touch"] })).toBe("requires_approval");
});

it("reads a line with thousands of parts, and one with hundreds in each other", () => {
  const many = `echo "${"${x:-{}".repeat(4_000)}\nb"; touch mark`;
  expect(decide(many, { deny: ["touch"] })).toBe("denied");
  expect(decide(many, { deny: ["rm"] })).toBe("allowed");
  const deep = `echo "${"$((1+".repeat(400)}1${"))".repeat(400)}"\ntouch mark`;
  expect(decide(deep, { deny: ["touch"] })).toBe("denied");
  expect(decide(deep, { deny: ["rm"] })).not.toBe("allowed");
});

it("does not allow a line with more parts than their ends are looked for", () => {
  const line = "((a ".repeat(6_000);
  expect(lexShellLine(line, "bash").anomalies).toContain("unterminated (");
  expect(decide(`${line}\ntouch mark`, { deny: ["touch"] })).not.toBe("allowed");
});
