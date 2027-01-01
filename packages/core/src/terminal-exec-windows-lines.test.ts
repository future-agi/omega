import { describe, expect, it } from "vitest";
import {
  planTerminalExecCommand,
  shellLineArgs,
  terminalExecSpawnArgv,
} from "./terminal-exec-command.js";

const plan = (line: string, args: readonly string[] = []) =>
  planTerminalExecCommand(line, args, "win32");

describe("a terminal_exec line on Windows", () => {
  it.each([
    ["npm test && npm run lint", "operator"],
    ["npm test || echo failed", "operator"],
    ["npm test 2>&1 | tail -20", "operator"],
    ["cat a.txt |wc -l", "operator"],
    ["cat a.txt| wc -l", "operator"],
    ["cd src; ls", "operator"],
    ["node server.js &", "operator"],
    ["node report.js > out.txt", "operator"],
    ["node report.js >out.txt", "operator"],
    ["node report.js 2>err.txt", "operator"],
    ["node report.js >> out.txt", "operator"],
    ["sort < names.txt", "operator"],
    ["cd src\nls", "newline"],
    ["CI=1 npm test", "assignment"],
    ['"C:\\Program Files\\nodejs\\node.exe" -v && echo ok', "operator"],
  ])("gives %j to a shell: no program knows what to do with the signs", (line, construct) => {
    expect(plan(line)).toEqual({ kind: "shell", line, construct });
  });

  it.each([
    ["curl http://localhost/?a=1&b=2", ["curl", "http://localhost/?a=1&b=2"]],
    ["dotnet build /p:A=1;B=2", ["dotnet", "build", "/p:A=1;B=2"]],
    ["dotnet test --filter Fast|Slow", ["dotnet", "test", "--filter", "Fast|Slow"]],
    ["rg List<int> src", ["rg", "List<int>", "src"]],
    ['rg "a && b" src', ["rg", "a && b", "src"]],
    ["rg 'a | b' src", ["rg", "a | b", "src"]],
    ['node -e "a();\nb()"', ["node", "-e", "a();\nb()"]],
    ["prettier --check *.ts", ["prettier", "--check", "*.ts"]],
    ["echo $HOME", ["echo", "$HOME"]],
    ["node -e `x`", ["node", "-e", "`x`"]],
    ["C:\\PROGRA~1\\x\\y.exe (a)", ["C:\\PROGRA~1\\x\\y.exe", "(a)"]],
    ['say \\"a && b\\"', undefined],
  ])("keeps %j as it ran before, where a sign is a part of a word or in quotes", (line, argv) => {
    if (argv === undefined) expect(plan(line).kind).toBe("shell");
    else expect(plan(line)).toEqual({ kind: "argv", argv, split: true });
  });

  it.each([
    "cmd /c dir && echo x",
    "cmd.exe /d /c type a.txt | findstr x",
    "powershell -Command Get-Process | Select-Object -First 1",
    '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -c Get-Date; Get-Host',
  ])("leaves %j to the shell it names, which reads the rest in its own language", (line) => {
    expect(plan(line).kind).toBe("argv");
  });

  it("never takes apart a call that gives its arguments itself", () => {
    expect(plan("npm", ["test", "&&", "x"])).toEqual({
      kind: "argv",
      argv: ["npm", "test", "&&", "x"],
      split: false,
    });
  });

  it("starts the line as the shell tool does", () => {
    const line = "npm test && npm run lint";
    expect(terminalExecSpawnArgv(plan(line))).toEqual(["bash", "-lc", line]);
  });
});

describe("shellLineArgs", () => {
  it("hands bash and zsh the line as it is, as a login shell or not", () => {
    for (const shell of ["bash", "/bin/zsh", "C:\\Program Files\\Git\\bin\\bash.exe"]) {
      expect(shellLineArgs(shell, "ls && pwd")).toEqual(["-lc", "ls && pwd"]);
      expect(shellLineArgs(shell, "ls && pwd", false)).toEqual(["-c", "ls && pwd"]);
    }
  });

  it("hands PowerShell the line readable, without a profile, and with the exit code of its end", () => {
    for (const shell of ["pwsh", "powershell.exe", "C:\\Program Files\\PowerShell\\7\\pwsh.exe"]) {
      const args = shellLineArgs(shell, "npm test");
      expect(args.slice(0, -1)).toEqual(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]);
      // Never -EncodedCommand: nobody who grades or reads the line could see what it runs.
      expect(args.at(-1)).toMatch(/^npm test\n\n/u);
      expect(args.at(-1)).toContain("$LASTEXITCODE");
      expect(shellLineArgs(shell, "npm test", false)).toEqual(args);
      expect(terminalExecSpawnArgv(plan("npm test | more"), shell)).toEqual([
        shell,
        ...shellLineArgs(shell, "npm test | more"),
      ]);
    }
  });
});
