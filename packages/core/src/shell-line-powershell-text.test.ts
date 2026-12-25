/** How a line for PowerShell is written for the shell lexer: only for finding its commands, not for running it. */
import { afterEach, describe, expect, it } from "vitest";
import { lexShellLine } from "./shell-line-lexer.js";
import { powerShellAsShellLine } from "./shell-line-powershell-text.js";
import { createOmegaWorkerCommandApproval } from "./worker-command-approval.js";
import { gradeSandboxCommandApproval } from "./sandbox-command-risk.js";
import {
  ShellReadBudget,
  ShellReadingTooLarge,
  formatOmegaShellArgv,
  readShellSegments,
  withStartedLine,
  withinShellReadBudget,
} from "./worker-command-segments.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const on = (name: string): void =>
  void Object.defineProperty(process, "platform", { ...platform, value: name });
afterEach(() => void Object.defineProperty(process, "platform", platform));

describe("powerShellAsShellLine", () => {
  it.each([
    ["a sign of its escapes is a space in a string", 'Write-Host "a`tb`n"', 'Write-Host "a b "'],
    ["a quote behind a backtick is text", 'Write-Host "a`"b"', 'Write-Host "a\\"b"'],
    [
      "a letter with a meaning only in PowerShell 7 is that letter",
      "Write-Host a`ub a`ec",
      "Write-Host a\\ub a\\ec",
    ],
    ["it is that letter in a string too", 'Write-Host "a`ub a`ec"', 'Write-Host "aub aec"'],
    ["a quote written twice is text", 'Write-Host "a""b"', 'Write-Host "a\\"b"'],
    ["a backslash is an ordinary sign", 'dir "C:\\a\\"', 'dir "C:\\\\a\\\\"'],
    ["a variable stays one", 'Write-Host "$x `$y"', 'Write-Host "$x \\$y"'],
    [
      "a line goes on behind a backtick",
      "Get-ChildItem `\n  -Path src",
      "Get-ChildItem \\\n  -Path src",
    ],
    [
      "it goes on over a line break of Windows too",
      "Get-ChildItem `\r\n  -Path src",
      "Get-ChildItem \\\n  -Path src",
    ],
    [
      "a sign behind a backtick outside a string is that sign",
      "Write-Host a` b`;c",
      "Write-Host a\\ b\\;c",
    ],
    [
      "commands in a string stay commands",
      'Write-Host "a $((Get-Date).Year) b"; Get-Host',
      'Write-Host "a $((Get-Date).Year) b"; Get-Host',
    ],
    [
      "brackets in a command in a string",
      "Write-Host \"$((Get-Date).ToString('a''b')) c\"",
      "Write-Host \"$((Get-Date).ToString('ab')) c\"",
    ],
    [
      "a string in a command in a string",
      'Write-Host "a $(Get-Date -Format "yyyy") b"',
      'Write-Host "a $(Get-Date -Format "yyyy") b"',
    ],
    [
      "a backslash outside a string is one too",
      "dir C:\\a\\; Get-Date",
      "dir C:\\\\a\\\\; Get-Date",
    ],
    [
      "a single quote written twice does not end the string",
      "Write-Host 'it''s'; Get-Date",
      "Write-Host 'its'; Get-Date",
    ],
    ["a # inside a word starts no comment", "Write-Host a#b; Get-Date", "Write-Host a#b; Get-Date"],
    ["a here-string without text", '@"\n"@; Get-Date', '""; Get-Date'],
    ["single quotes hold everything", "Write-Host 'a`n$x'", "Write-Host 'a`n$x'"],
    ["a comment is left out", "Get-Date # it's `", "Get-Date "],
    ["a comment over lines is a space", "Get-Date <# a\nb #> -Utc", "Get-Date   -Utc"],
    [
      "the quotes of a text program count as quotes",
      "Write-Host \u201ca`n\u201d",
      'Write-Host "a "',
    ],
    ["a here-string is a string", '@"\na "b" `n\n"@', '"\na \\"b\\"  "'],
    ["a here-string in single quotes holds everything", "@'\n$(a) `\n'@", "''"],
  ])("%s", (_name, line, shell) => {
    expect(powerShellAsShellLine(line)).toEqual({ line: shell, open: false });
  });

  it.each([
    '$s = ((Get-Content a.txt) -join "`n")',
    'Write-Host "Home $($x.a["k"])`n"',
    'if ((Get-Item a.txt).Length -gt 0) { Write-Host "ok`n" }',
    '"$(Get-Date -Format yyyy)`r`n"',
    "Get-ChildItem `\n  -Path src `\n  -Filter *.md",
  ])("leaves no quote or backtick open: %j", (line) => {
    const { anomalies } = lexShellLine(powerShellAsShellLine(line).line);
    expect(anomalies.filter((anomaly) => /quote/.test(anomaly))).toEqual([]);
  });

  it.each([
    'Write-Host "a`"',
    "Write-Host 'a''",
    '@"\na',
    "@'\na '@",
    "Get-Date <# a",
    'Write-Host "$(Get-Date"',
  ])("says that a string or a comment has no end: %j", (line) => {
    expect(powerShellAsShellLine(line).open).toBe(true);
  });

  it("does not say so of an open bracket, which may be one the reader does not know", () => {
    expect(powerShellAsShellLine("Write-Host (Get-Date").open).toBe(false);
  });

  it("takes a line with many # once too", () => {
    const started = Date.now();
    expect(powerShellAsShellLine(`echo ${"a#".repeat(100_000)}`).line).toHaveLength(200_005);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("takes a long line once from start to end", () => {
    const line = 'Write-Host "a`n$($x)`"b"; '.repeat(8_000);
    const started = Date.now();
    expect(powerShellAsShellLine(line).line.length).toBeGreaterThan(line.length / 2);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("the reading allowance", () => {
  const markdown = "- run `npm test` (see `docs`)\n".repeat(200);

  it("is not touched by the reading as a line for PowerShell too", () => {
    on("win32");
    const command = `printf '%s' '${markdown}' > out.md`;
    const policy = { deny: ["git push"] };
    const judge = (): object => createOmegaWorkerCommandApproval({ command, policy });
    const spent = (judgement: () => object): number => {
      const budget = new ShellReadBudget(command.length);
      withinShellReadBudget(budget, judgement);
      return budget.spent;
    };
    expect(spent(judge)).toBe(spent(() => withStartedLine(judge)));
  });

  it("has an end for that reading too", () => {
    const budget = new ShellReadBudget(10);
    budget.aside.exhaust();
    const read = (line: string) => () =>
      withinShellReadBudget(budget, () => readShellSegments(line));
    expect(read("pwsh -Command Get-Date")).toThrow(ShellReadingTooLarge);
    expect(read("echo date")).not.toThrow();
  });

  it("counts a command that both readings find once", () => {
    expect(readShellSegments("pwsh -Command 'Get-Date; Get-Host'").ruled).toEqual([]);
  });
});

describe("an ordinary line with a backtick", () => {
  it.each([
    'git commit -m "fix `"push`" again"',
    'echo "Rotated \\`$file\' at `date`."',
    "echo `date` 'git push'",
    'Write-Host "to publish: git push`n"',
    "powershell -Command 'Write-Host \"run git push`n\"'",
    'git commit -m "use \\`run\\`"; echo "first a; git push"',
    'echo "on `date`"; echo "next: b; git push"; echo "c; git push"',
    "echo 'a `date`'; echo 'b; git push'; echo 'c `date`'",
  ])("is not taken for a command that it only names: %j", (command) => {
    for (const system of ["linux", "darwin", "win32"]) {
      on(system);
      for (const policy of [{ deny: ["git push"] }, { requireApprovalFor: ["git push"] }])
        expect(createOmegaWorkerCommandApproval({ command, policy }).decision).toBe("allowed");
    }
  });

  it("is read on Windows for the shell that Omega starts it with", () => {
    on("win32");
    const line = 'echo "a `date`"; echo "b; git push"; echo "c `date`"';
    for (const argv of [
      ["bash", "-lc", line],
      ["C:\\Program Files\\Git\\bin\\bash.exe", "-c", line],
      ["git", "commit", "-m", "don't run `npm test` first; git push; it's `ok` then"],
      ["bash", "-lc", "echo \"don't run `npm test` first; git push; it's `ok` then\""],
    ])
      for (const policy of [{ deny: ["git push"] }, { requireApprovalFor: ["git push"] }])
        expect(
          gradeSandboxCommandApproval({ command: formatOmegaShellArgv(argv), policy }).decision,
        ).toBe("allowed");
  });

  it.each([
    'echo "a `date`"; echo "b; git push"; echo "c `date`"',
    'git commit -m "use `npm test`" -m "then; git push" -m "not `npm run`"',
  ])("is read as the shell of a Mac or of Linux reads it there: %j", (command) => {
    for (const system of ["linux", "darwin"]) {
      on(system);
      for (const policy of [{ deny: ["git push"] }, { requireApprovalFor: ["git push"] }])
        expect(createOmegaWorkerCommandApproval({ command, policy }).decision).toBe("allowed");
    }
  });
});
