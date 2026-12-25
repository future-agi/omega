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
      'Write-Host "a $( (Get-Date).Year) b"; Get-Host',
    ],
    [
      "brackets in a command in a string",
      "Write-Host \"$((Get-Date).ToString('a''b')) c\"",
      "Write-Host \"$( (Get-Date).ToString(: 'ab')) c\"",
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
    ["a here-string without text", '@"\n"@; Get-Date', ': ""; Get-Date'],
    ["single quotes hold everything", "Write-Host 'a`n$x'", "Write-Host 'a`n$x'"],
    ["a comment is left out", "Get-Date # it's `", "Get-Date "],
    ["a comment over lines is a space", "Get-Date <# a\nb #> -Utc", "Get-Date   -Utc"],
    [
      "the quotes of a text program count as quotes",
      "Write-Host \u201ca`n\u201d",
      'Write-Host "a "',
    ],
    ["a here-string is a string", '@"\na "b" `n\n"@', ': "\na \\"b\\"  "'],
    ["a here-string in single quotes holds everything", "@'\n$(a) `\n'@", ": ''"],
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

  it.each(["${a", "'a';", "iex 'a';", "@{ a = 1 };", "((", "if  ", "{ "])(
    "takes a line with many %j in a time that grows with its length",
    (part) => {
      const started = Date.now();
      powerShellAsShellLine(part.repeat(200_000 / part.length));
      expect(Date.now() - started).toBeLessThan(2_000);
    },
  );

  it("takes a long line once from start to end", () => {
    const line = 'Write-Host "a`n$($x)`"b"; '.repeat(8_000);
    const started = Date.now();
    expect(powerShellAsShellLine(line).line.length).toBeGreaterThan(line.length / 2);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("an ordinary line for PowerShell", () => {
  it.each([
    "$v = git rev-parse HEAD",
    "$v = git rev-parse HEAD; Write-Host $v",
    "$msg = 'git push'",
    '$msg = "git push"; Write-Host $msg',
    "$h = @{ cmd = 'git push'; n = 1 }",
    "$h = @{ cmd = 'git push'\n n = 1 }; $h.cmd",
    "$a = 'git push', 'npm test'",
    "$x.Name = 'git push'",
    "$x['git push'] = 1",
    "[string]$s = 'git push'",
    "$s += 'git push'",
    "$n = 1 + 2",
    "$n++",
    "$ok = $x -eq 'git push'",
    "$ok = $x -match '^git push'",
    "$t = Get-Date -Format yyyy",
    "$env:MSG = 'git push'",
    "$c = { git status }",
    "$r = (git status) -join ','",
    "try { npm test } catch { exit 1 }",
    "try { npm test } catch { Write-Host 'git push failed' } finally { Write-Host 'done' }",
    "try { npm test } catch [System.Exception] { throw 'git push failed' }",
    "if ($x) { npm test }",
    "if ($x -eq 'git push') { Write-Host 'yes' } else { Write-Host 'no' }",
    "if (Test-Path .\\a.txt) { Get-Content .\\a.txt }",
    "if (-not (Test-Path a)) { New-Item a }",
    "foreach ($f in Get-ChildItem) { $f.Name }",
    "foreach ($c in 'git push', 'npm test') { Write-Host $c }",
    "for ($i = 0; $i -lt 3; $i++) { Write-Host $i }",
    "while ($false) { npm test }",
    "do { npm test } while ($false)",
    "switch ($x) { 1 { npm test } 2 { npm run lint } }",
    "function Deploy { npm run build }",
    "function Deploy($a) { npm run build }; Write-Host 'git push'",
    "param([string]$a = 'git push') Write-Host $a",
    "Get-ChildItem | ForEach-Object { $_.Name }",
    "Get-ChildItem | Where-Object { $_.Length -gt 1 }",
    "Get-ChildItem | Where-Object { $_.Name -like 'git push*' }",
    "Get-ChildItem | % { $_.Name }",
    "Get-ChildItem | ? { $_.Name -eq 'git push' }",
    "Get-ChildItem | Sort-Object { $_.Length } -Descending | Select-Object -First 3",
    '1..3 | ForEach-Object { Write-Host "git push $_" }',
    "Get-Process | Select-Object Name, @{ n = 'git push'; e = { $_.Id } }",
    "'a','b' | ForEach-Object { \"$_ git push\" }",
    "Invoke-Command -ScriptBlock { npm test }",
    "Start-Job { npm test } | Wait-Job",
    "& $msbuild /t:Build",
    "& $msbuild /t:Build /m; if ($LASTEXITCODE -ne 0) { exit 1 }",
    '& "$env:ProgramFiles\\Git\\bin\\git.exe" status',
    "& { npm test }",
    "& (Join-Path $x 'a.ps1')",
    "& $c push",
    "return 'git push'",
    "return $x",
    "throw 'git push'",
    "Write-Host 'git push'",
    "Write-Host git push",
    'Write-Output "to publish: git push"',
    "echo git push",
    "npm run git push",
    "$x = 1 # git push",
    "# git push",
    "Write-Host a#git push",
    "@'\ngit push\n'@ | Set-Content a.txt",
    '$t = @"\nrun git push\n"@',
    'Write-Host "$(Get-Date) git push"',
    "($x -eq 'git push')",
    "!$x",
    "$x | Write-Host",
    "npm test; if ($?) { npm run build }",
    "npm test || Write-Host 'git push'",
    "git commit -m 'git push later'",
    'git commit -m "feat: a = b { git push }"',
    "git log --format='%h git push'",
    "git config alias.p 'git push'",
    "gh pr create --title 'git push' --body 'x = git push'",
    "docker run --rm a sh -c 'echo git push'",
    "iex 'Write-Host \"git push\"'",
    "iex $x",
    'Invoke-Expression "$x status"',
    "Set-Alias p 'git push'",
    "$PSVersionTable.PSVersion",
    "Select-String 'git push' *.md",
    "Get-Content a.txt | Select-String -Pattern 'git push'",
    "rg 'git push' src",
    "$x = 5kb; $y = 0x1F",
    '$j = \'{ "cmd": "git push" }\' | ConvertFrom-Json',
    "$w = Get-ChildItem -Recurse | Measure-Object",
    "python -c \"print('git push')\"",
    "node -e \"const a = { b: 'git push' }; console.log(a)\"",
    "awk '{ print $1 }' a.txt",
    "make TARGET=git push",
  ])("is not taken for a command that it only names: %j", (line) => {
    const command = `pwsh -NoProfile -Command '${line.replaceAll("'", "'\\''")}'`;
    for (const policy of [{ deny: ["git push"] }, { requireApprovalFor: ["git push"] }])
      expect(createOmegaWorkerCommandApproval({ command, policy }).decision).toBe("allowed");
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

  it.each([
    '[ $x = 1 ] && echo "then; git push"',
    '. ./env.sh; echo "a; git push"',
    'f() { return 1; }; f || echo "a; git push"',
    'for f in *.md; do echo "$f; git push"; done',
    'if (cd src && ls); then echo "a; git push"; else { echo "b"; }; fi',
    "x=$((1 + 2)); echo $x '; git push'",
    'git log --format="%h | % { git push }"',
    "awk '{ $1 = \"\"; print }' a.txt; echo 'git push'",
    "ls {a,b} ${HOME}; echo 'git push'",
    'echo "$x = git push"',
    'echo "say \\"x; git push \\" now"',
  ])("for Git Bash is not taken for one on Windows either: %j", (command) => {
    on("win32");
    for (const policy of [{ deny: ["git push"] }, { requireApprovalFor: ["git push"] }])
      expect(createOmegaWorkerCommandApproval({ command, policy }).decision).toBe("allowed");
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
