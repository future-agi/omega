/**
 * Lines for PowerShell, where a backtick makes the next sign text. No shell runs their end, for there a quote, a parenthesis
 * or a backtick stays open: they are judged as a line whose parts have a certain end.
 */
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { LocalSandbox, type LocalSandboxOptions } from "./sandbox.js";
import { lexShellLine } from "./shell-line-lexer.js";
import {
  createOmegaWorkerCommandApproval,
  type OmegaWorkerCommandApprovalPolicy,
} from "./worker-command-approval.js";

vi.setConfig({ testTimeout: 60_000 });

const decide = (command: string, policy: OmegaWorkerCommandApprovalPolicy): string =>
  createOmegaWorkerCommandApproval({ command, policy }).decision;

let root = "";
beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-open-end-")));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function refuses(
  command: string,
  args: string[],
  options: Partial<LocalSandboxOptions>,
): Promise<boolean> {
  const sandbox = new LocalSandbox({ mode: "local", root, ...options });
  return (await sandbox.inspectCommand({ command, args })).refusal !== undefined;
}

const RULES: readonly [string, Partial<LocalSandboxOptions>][] = [
  ["a protected path", { antiLeak: { forbiddenPaths: [".env"] } }],
  ["a denied program", { commandDenylist: ["zz"] }],
  ["a deny rule", { commandApproval: { deny: ["git push"] } }],
];

describe("an ordinary line for PowerShell", () => {
  const LINES = [
    '$s = ((Get-Content a.txt) -join "`n")',
    '(Get-Content a.txt) -join "`n"',
    '$x = (Get-Content a.txt) -split "`n"',
    'Write-Host "Home $($x)`n"',
    '"`r`n"',
    'Write-Host "a $(($x).Name)`n"',
    'Write-Host "${env:HOME}`n"',
    '$t = ((Get-Date).Year.ToString() + "`t" + $x)',
    'if ((Get-Item a.txt).Length -gt 0) { Write-Host "ok`n" }',
    'if (((Get-Item a.txt).Length) -gt 0) { Write-Host "ok`n" }',
    '$o = @((Get-ChildItem).Name) -join "`n"',
    '((Get-Content a.txt) -replace "x", "`t") | Set-Content b.txt',
    "((Get-Content 'a.txt') -join \"`n\") | Set-Content 'b.txt'",
    '[Console]::WriteLine("a`tb")',
    '$h = @{ a = "x`n" }; $h.a',
    'Write-Host "$($x.a["k"])`n"',
    'Write-Host "it\'s ${env:HOME}`n50% `""',
    'git commit -m "a`nb"',
    '$s = ((Get-Content a.txt) -join "`r`n")',
    "Get-ChildItem `\n  -Path src",
    'Get-ChildItem `\n  -Path "${env:HOME}`$" `\n  -Filter *.md',
    'Write-Host "one"\nWrite-Host "${env:HOME}`n"',
    'Write-Host "a`"b"',
    '((Get-Content a.txt) -join "`n").Trim()',
    'foreach ($f in (Get-ChildItem)) { "$($f.Name)`n" }',
    '$j = (($x | ConvertTo-Json) + "`n")',
    '((Get-Content a.txt) -join "`t") + "`n"',
    '("a`t" + $(Get-Date)) -join "b`n"',
    '("$($a)`t$($b)" -f 1) + "`n"',
    '@("a $($x)`t", \'x\') -join "$($y)`n"',
    'Write-Host "a `"${env:USERNAME}`" b"',
    'Write-Host "${env:ProgramFiles(x86)}\\a`n"',
    '((Get-Item (Join-Path a b)).Length) -join "`n"',
    '$x=((Get-Content a.txt) -join "`n")',
    '$x+=((Get-Content a.txt) -join "`n")',
  ];

  it.each(LINES)("is asked about by no policy that does not name its commands: %j", (line) => {
    for (const policy of [
      {},
      { deny: ["git push"] },
      { requireApprovalFor: ["git push"] },
      { allow: ["*"] },
      { allow: ["*"], deny: ["git push"] },
    ])
      expect(decide(line, policy)).toBe("allowed");
  });

  it.each(LINES)("is not refused by a sandbox for what it may hide: %j", async (line) => {
    for (const [name, options] of RULES) {
      expect(await refuses("powershell", ["-Command", line], options), name).toBe(false);
      expect(await refuses("bash", ["-c", line], options), name).toBe(false);
    }
  });

  it("may start with a sum: PowerShell takes no `*` for the name of a program", async () => {
    const line = '(((1 + 2) * 3).ToString() + "`n")';
    for (const [name, options] of RULES) {
      expect(await refuses("powershell", ["-Command", line], options), name).toBe(false);
      expect(await refuses("bash", ["-c", `powershell -Command '${line}'`], options), name).toBe(
        false,
      );
    }
    for (const other of ["(1) * 3", "powershell -Command 'Get-Date'; (1) * 3"])
      expect(await refuses("bash", ["-c", other], { commandDenylist: ["zz"] }), other).toBe(true);
  });
});

describe("a long line", () => {
  it("is looked at once, however long it is", () => {
    const line = `$x = ((${'\'a\' + "b`"" + '.repeat(12_000)}"c\`n")`;
    const started = Date.now();
    expect(lexShellLine(line).unread).toBe(false);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
