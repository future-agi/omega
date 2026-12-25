import { describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import { hasPipedCodeReadingInterpreter } from "./sandbox-command-risk.js";
import { givesNoInput, scanShellInvocation } from "./shell-line-wrappers.js";

/** What the words after `powershell` or `pwsh` are: the text of a command, a script file, input, or nothing to run. */
function kind(...words: readonly (string | undefined)[]): string {
  const kinds = ["powershell", "pwsh", "PowerShell.exe", "/opt/ps/pwsh", "pwsh-7.4"].map(
    (program) => {
      const scan = scanShellInvocation([program, ...words], 1);
      if (scan.uncertain) return "unknown";
      if (scan.command !== undefined) return `text ${words[scan.command - 1]}`;
      if (scan.script !== undefined) return `script ${words[scan.script - 1]}`;
      return scan.stdin ? (scan.idle === true ? "idle" : "input") : "nothing";
    },
  );
  expect(new Set(kinds).size).toBe(1);
  return kinds[0]!;
}

describe("the words PowerShell is given", () => {
  it.each([
    [["-Command", "Get-Date"], "Get-Date"],
    [["-c", "Get-Date"], "Get-Date"],
    [["-com", "Get-Date"], "Get-Date"],
    [["--command", "Get-Date"], "Get-Date"],
    [["-EncodedCommand", "RwBlAHQA"], "RwBlAHQA"],
    [["-e", "RwBlAHQA"], "RwBlAHQA"],
    [["-enc", "RwBlAHQA"], "RwBlAHQA"],
    [["-ec", "RwBlAHQA"], "RwBlAHQA"],
    [["Get-Date"], "Get-Date"],
    [["Get-ChildItem src"], "Get-ChildItem src"],
    [["-NoProfile", "Get-Date"], "Get-Date"],
    [["-nop", "-noni", "-nol", "Get-Date"], "Get-Date"],
    [["-ExecutionPolicy", "Bypass", "Get-Date"], "Get-Date"],
    [["-ep", "Bypass", "-w", "Hidden", "Get-Date"], "Get-Date"],
    [["-Version", "5.1", "Get-Date"], "Get-Date"],
    [["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "Get-Date"], "Get-Date"],
    [["\u2013nop", "\u2013c", "Get-Date"], "Get-Date"],
    [["-other", "Get-Date"], "-other"],
    [["-wd", "x; Get-Date"], "x; Get-Date"],
    [["build.ps1", ";", "Get-Date"], "build.ps1"],
    [["build.ps1; Get-Date"], "build.ps1; Get-Date"],
    [["& ./build.ps1"], "& ./build.ps1"],
    [["my scripts/build.ps1"], "my scripts/build.ps1"],
  ])("reads %j as the text of a command", (words, text) => {
    expect(kind(...words)).toBe(`text ${text}`);
  });

  it.each([
    [["-File", "build.ps1"], "build.ps1"],
    [["-f", "build.ps1", "-Config", "Release"], "build.ps1"],
    [["-NoProfile", "-File", "build.ps1"], "build.ps1"],
    [
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "./tools/build.ps1"],
      "./tools/build.ps1",
    ],
    [["build.ps1"], "build.ps1"],
    [[".\\tools\\build.ps1"], ".\\tools\\build.ps1"],
    [["/srv/app/build.ps1"], "/srv/app/build.ps1"],
    [["-nop", "build.ps1", "-Config", "Release"], "build.ps1"],
  ])("reads %j as a script file", (words, script) => {
    expect(kind(...words)).toBe(`script ${script}`);
  });

  it("finds nothing to run where it only informs or is given no command", () => {
    for (const words of [["-Help"], ["-h", "Get-Date"], ["-?"], ["/?"], ["-File"]])
      expect(kind(...words)).toBe("nothing");
    for (const words of [[], ["-Version"], ["-v"], ["-NoProfile"], ["-ep", "Bypass"]])
      expect(kind(...words)).toBe("idle");
  });

  it("reads commands from its input for `-`, and does not guess a word that is not known", () => {
    for (const words of [["-"], ["-nop", "-"], ["-File", "-"]])
      expect(kind(...words)).toBe("input");
    expect(kind(undefined)).toBe("unknown");
    expect(kind("-nop", undefined)).toBe("unknown");
    expect(kind("-Command")).toBe("unknown");
  });

  it("reads what is piped to it as commands, unless it was given a command or a script", () => {
    for (const line of [
      "cat a | powershell",
      "cat a | pwsh -nop",
      "cat a | pwsh -ExecutionPolicy Bypass",
      "cat a | powershell -ep Bypass -",
      "cat a | pwsh -NoExit -File build.ps1",
      "cat a | pwsh -noe build.ps1",
    ])
      expect(hasPipedCodeReadingInterpreter(line)).toBe(true);
    for (const line of [
      "cat a | pwsh -File build.ps1",
      "cat a | pwsh -nop -File build.ps1",
      "cat a | pwsh build.ps1",
    ])
      expect(hasPipedCodeReadingInterpreter(line)).toBe(false);
  });

  it("is left alone without a command only where the whole line shows that it gets no input", async () => {
    const sandbox = new LocalSandbox({
      mode: "local",
      root: process.cwd(),
      commandDenylist: ["shutdown"],
    });
    const unresolved = async (line: string) => {
      const { refusal, unresolved: found } = await sandbox.inspectCommand({
        command: "bash",
        args: ["-c", line],
      });
      expect(refusal, line).toBeUndefined();
      return found.length;
    };
    for (const line of [
      "P",
      "P -nop",
      "P -Version",
      "P -Version 2>&1",
      "cd src && P -Version; echo 'a, b'",
      "P -Version > v.txt",
      "P -NoExit -File a.ps1",
      "cat a | P -File a.ps1",
      "P a.ps1 < a",
      "cat a | xargs P -File a.ps1",
      "xargs -n 1 P -nop -f a.ps1 b",
    ])
      expect(await unresolved(line.replaceAll("P", "pwsh")), line).toBe(0);
    for (const line of [
      "cat a | { P; }",
      "cat a | ( P -nop )",
      "cat a |& P",
      "(cat a) | (P\n)",
      "cat a | { P\n}",
      "cat a | if :; then P; fi",
      "cat a | while :; do P; done",
      "{ P; } <<<'a'",
      "( P ) <<<'a'",
      "f() { P; }; f <<<'a'",
      "f() { P; }; cat a | f",
      "exec 0<<<'a'; P",
      "exec <a; P",
      "P < a",
      "{ P; } < a",
      "coproc P; echo a >&63",
      "echo a > b & P",
      "P -Version <<<'a'",
      "P -NoExit -File a.ps1 < a",
      "P -noe a.ps1 < a",
      "cat a | P -NoExit -File a.ps1",
      "cat a | P -noe -f a.ps1",
      "cat a | P | cat",
      "cat a | xargs P",
      "cat a | xargs P -c",
      "cat a | xargs P -File",
      "cat a | xargs P a.ps1",
      "cat a | xargs -I{} P -File {}",
      "cat a | xargs P -NoExit -File a.ps1",
      "timeout 5 P",
      "nohup P",
    ]) {
      expect(await unresolved(line.replaceAll("P", "pwsh")), line).toBeGreaterThan(0);
    }
    for (const text of ["a >&2", "a\nb", "a && b"]) expect(givesNoInput(text), text).toBe(true);
    for (const text of ["a >&3", "a >&12", "a & b", "a $B", "a `b`", "a <&3"])
      expect(givesNoInput(text), text).toBe(false);
  });

  it("leaves other shells as they are", () => {
    expect(scanShellInvocation(["bash", "-o", "pipefail", "-c", "ls"], 1)).toEqual({
      command: 4,
      stdin: false,
      uncertain: false,
    });
    expect(scanShellInvocation(["bash"], 1)).toEqual({ stdin: true, uncertain: false });
  });
});
