// What omega web decides about a command written the Windows way. The rules read process.platform when they run.
import { afterEach, describe, expect, it } from "vitest";
import type { ToolApprovalRequest } from "@omega/core";
import { asBuiltInCall } from "./chat/built-in-request.test-helper.js";
import { createWebApprovalHandler } from "./web-approval-gate.js";

const realPlatform = process.platform;
afterEach(() => Object.defineProperty(process, "platform", { value: realPlatform }));

/** The decision of omega web in a trusted folder, with nothing but the risk of the command to go by. */
async function decide(
  platform: NodeJS.Platform,
  command: string,
  args?: readonly string[],
): Promise<boolean> {
  Object.defineProperty(process, "platform", { value: platform });
  const toolName = (
    args === undefined ? "shell" : "terminal_exec"
  ) as ToolApprovalRequest["toolName"];
  const request = asBuiltInCall({
    id: "a",
    toolName,
    callId: "c",
    arguments: args === undefined ? { command } : { command, args: [...args] },
    reason: "test",
  });
  return (await createWebApprovalHandler({ trustAllowsAutoApprovals: () => true })(request))
    .approved;
}

const REFUSED = [
  "del a.txt",
  "rd /s /q build",
  "format C:",
  "Remove-Item a.txt",
  "cmd /c dir",
  "cmd /c del a.txt",
  "cmd.exe /C dir",
  "cmd //c dir",
  "powershell -enc AAAA",
  "powershell -Command Remove-Item a.txt",
  "powershell.exe -e AAAA",
  "bash.exe -c ls",
  "find.exe . -delete",
  "git.exe push origin main",
];

describe("omega web and Windows commands", () => {
  it.each(REFUSED)(
    "refuses %s on Windows, as a line or as a program with arguments",
    async (command) => {
      const [program = "", ...args] = command.split(" ");
      expect(await decide("win32", command)).toBe(false);
      expect(await decide("win32", program, args)).toBe(false);
    },
  );

  it.each([
    'start "my t" del a.txt',
    'start "my t" powershell -enc AAAA',
    "start /d C:\\x cmd /c dir",
    "winpty env del a.txt",
  ])("refuses %s, by the program start or winpty runs", async (command) => {
    expect(await decide("win32", command)).toBe(false);
  });

  it("still runs low-risk commands on Windows, with or without .exe", async () => {
    for (const command of [
      "ls",
      "git.exe status",
      "node.exe --version",
      "rmdir build",
      "git log --format=%h",
    ]) {
      expect(await decide("win32", command), command).toBe(true);
    }
  });

  it("decides the same lines as before on Linux and macOS", async () => {
    for (const platform of ["linux", "darwin"] as const) {
      for (const command of ["del a.txt", "format C:", "cmd /c dir", "git.exe status"]) {
        expect(await decide(platform, command), command).toBe(true);
      }
    }
  });
});
