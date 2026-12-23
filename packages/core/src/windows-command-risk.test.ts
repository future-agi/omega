import { afterEach, describe, expect, it } from "vitest";
import { classifyHardenedCommandRisk } from "./sandbox-command-risk.js";
import { classifyOmegaCommandRisk } from "./worker-command-approval.js";

const realPlatform = process.platform;
function on(platform: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value: platform });
}
afterEach(() => on(realPlatform));

const RISKS: ReadonlyArray<readonly [string, "moderate" | "high" | "critical", string]> = [
  ["del a.txt", "high", "file_delete"],
  ["DEL /s /q src", "high", "file_delete"],
  ["erase a.txt", "high", "file_delete"],
  ["rd /s /q build", "high", "file_delete"],
  ["rmdir /S build", "high", "file_delete"],
  ["Remove-Item -Recurse -Force src", "high", "file_delete"],
  ["format C:", "critical", "format_filesystem"],
  ["format.com /q d:", "critical", "format_filesystem"],
  ["cmd /c dir", "moderate", "opaque_or_egress_shape"],
  ["cmd /c del /s src", "high", "file_delete"],
  ["cmd.exe /C rd/s/q src", "high", "file_delete"],
  ["cmd /cdel a.txt", "high", "file_delete"],
  ["cmd /s/c del a.txt", "high", "file_delete"],
  ["cmd //c 'del a.txt'", "high", "file_delete"],
  ['"C:\\Windows\\System32\\cmd.exe" /s /c "erase a.txt"', "high", "file_delete"],
  ["winpty cmd //c del a.txt", "high", "file_delete"],
  ['start "my t" del a.txt', "high", "file_delete"],
  ["start /d C:\\x del a.txt", "high", "file_delete"],
  ['start "" /b rd /s /q build', "high", "file_delete"],
  ['start "my t" cmd /c dir', "moderate", "opaque_or_egress_shape"],
  ['start "my t" "C:\\Windows\\System32\\cmd.exe" /c dir', "moderate", "opaque_or_egress_shape"],
  ["start C:\\Windows\\System32\\cmd.exe /c dir", "moderate", "opaque_or_egress_shape"],
  ['start "my t" powershell -enc AAAA', "high", "opaque_or_egress_shape"],
  ["winpty env del a.txt", "high", "file_delete"],
  ['start "t" format d:', "critical", "format_filesystem"],
  ["cmd /c d^el a.txt", "high", "opaque_or_egress_shape"],
  ["cmd /c format c:", "critical", "format_filesystem"],
  ["cmd /c powershell -enc AAAA", "high", "opaque_or_egress_shape"],
  ["powershell -Command Get-Date", "moderate", "opaque_or_egress_shape"],
  ["powershell -Command Remove-Item src", "high", "file_delete"],
  ["pwsh -c 'ri src -r'", "high", "file_delete"],
  ["powershell -NoProfile -enc AAAA", "high", "opaque_or_egress_shape"],
  ["powershell.exe -e AAAA", "high", "opaque_or_egress_shape"],
  ["PowerShell.EXE -EncodedCommand AAAA", "high", "opaque_or_egress_shape"],
  ["powershell -Command 'Format-Volume -DriveLetter D'", "critical", "format_filesystem"],
  ["echo ok && del a.txt", "high", "file_delete"],
];

const NAMED_WITH_AN_ENDING: ReadonlyArray<readonly [string, string]> = [
  ["rm.exe -rf src", "rm -rf src"],
  ['"C:\\Program Files\\Git\\usr\\bin\\RM.EXE" -r src', "rm -r src"],
  ["git.exe push origin main", "git push origin main"],
  ["git.exe clean -fd", "git clean -fd"],
  ["npx.cmd cowsay", "npx cowsay"],
  ['"C:\\tools\\npx.cmd" cowsay', "npx cowsay"],
  ["curl.exe https://example.com", "curl https://example.com"],
  ["python.exe -c 'print(1)'", "python -c 'print(1)'"],
];

// Words that only look like a Windows command: a folder, a file, a flag, text.
const STILL_LOW = [
  "rmdir src",
  "ls del",
  'grep -n "del x" f',
  "echo format c",
  "python3 del.py",
  "git log --format=%h",
  "npm run format",
  "prettier --format a",
  "docker ps --format json",
  "cat cmd.txt",
  "ls powershell",
  'start "my t" notepad a.txt',
  "start /wait /d C:\\del notepad a.txt",
  "winpty python3 del.py",
];

describe("the risk of Windows commands", () => {
  it.each(RISKS)("%s is %s on Windows", (command, level, factor) => {
    on("win32");
    for (const risk of [
      classifyOmegaCommandRisk(command),
      classifyHardenedCommandRisk({ command }),
    ]) {
      expect(risk.level).toBe(level);
      expect(risk.factors).toContain(factor);
    }
  });

  it.each(NAMED_WITH_AN_ENDING)("%s is graded as %s on Windows", (command, plain) => {
    on("win32");
    expect(classifyHardenedCommandRisk({ command }).level).toBe(
      classifyHardenedCommandRisk({ command: plain }).level,
    );
    expect(classifyHardenedCommandRisk({ command }).level).not.toBe("low");
  });

  it.each(STILL_LOW)("%s stays low on Windows", (command) => {
    on("win32");
    expect(classifyHardenedCommandRisk({ command })).toEqual({ level: "low", factors: [] });
  });

  it("reads none of these names on Linux and macOS, where they are not programs", () => {
    for (const platform of ["linux", "darwin"] as const) {
      on(platform);
      for (const command of [
        "del /s /q src",
        "rd /s /q build",
        "format C:",
        "cmd /c dir",
        "powershell -enc AAAA",
        "git.exe push origin main",
        'start "my t" del a.txt',
        "winpty cmd /c dir",
      ]) {
        expect(classifyHardenedCommandRisk({ command }), command).toEqual({
          level: "low",
          factors: [],
        });
      }
    }
  });

  it("reads a long line of these words in linear time", () => {
    on("win32");
    for (const word of [
      "cmd /c rd ",
      "powershell ",
      "format /a ",
      "cmd rd ",
      'start "start" ',
      "start /x ",
      'start "/c/start" ',
      "winpty ",
    ]) {
      const started = performance.now();
      classifyHardenedCommandRisk({ command: word.repeat(5_000) });
      classifyOmegaCommandRisk(word.repeat(5_000));
      expect(performance.now() - started, word).toBeLessThan(5_000);
    }
  }, 60_000); // eight measurements, each with its own limit

  it("reads the last of many words that may be the program start runs", () => {
    on("win32");
    const words = "/x ".repeat(20_000);
    const started = performance.now();
    expect(classifyOmegaCommandRisk(`start ${words}del a.txt`).level).toBe("high");
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
