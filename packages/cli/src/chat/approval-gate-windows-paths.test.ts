// Which paths the approval gate calls outside the project on Windows. There is no Windows disk here: node:path is its own
// Windows version, and no path below exists, so every answer comes from the words alone.
import { afterAll, describe, expect, it, vi } from "vitest";

const realPlatform = vi.hoisted(() => {
  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "win32" });
  return platform;
});
vi.mock("node:path", async (original) => {
  const { win32 } = await original<typeof import("node:path")>();
  return { ...win32, default: win32 };
});
vi.mock("node:os", async (original) => {
  const os = await original<typeof import("node:os")>();
  const homedir = () => "C:\\Users\\me";
  return { ...os, homedir, default: { ...os, homedir } };
});

import type { ToolApprovalRequest } from "@omega/core";
import { outsideWorkspacePathForWorkspace } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";

afterAll(() => Object.defineProperty(process, "platform", { value: realPlatform }));

function outside(
  toolName: "shell" | "terminal_exec",
  args: ToolApprovalRequest["arguments"],
): string | undefined {
  const request = asBuiltInCall({
    id: "a",
    toolName: toolName as ToolApprovalRequest["toolName"],
    callId: "c",
    arguments: args,
    reason: "test",
  });
  return outsideWorkspacePathForWorkspace(request, "C:\\work\\proj");
}

const OUTSIDE = [
  "C:\\Users\\me\\notes.txt",
  "c:\\users/me\\NOTES.txt",
  "C:/Users/me/notes.txt",
  "C://Users//me//notes.txt",
  "C:\\work\\proj\\..\\other\\x.txt",
  "C:\\work\\project-two\\x.txt",
  "C:\\work",
  "C:..\\other\\x.txt",
  "D:\\x.txt",
  "D:x.txt",
  "..\\other\\x.txt",
  "..\\",
  "..",
  "src\\..\\..\\other\\x.txt",
  "src\\..\\.. ",
  "~\\notes.txt",
  "~",
  "\\\\server\\share\\x.txt",
  "\\\\server\\share\\new (1).txt",
  "//server/share/new (1).txt",
  "\\\\?\\C:\\Users\\me\\notes.txt",
  "/c/Users/me/notes.txt",
  "/c/Users/me/My Documents/notes.txt",
  "/tmp/a b.txt",
  "\\Users\\me\\notes.txt",
  "C:\\Users\\me\\notes.txt.",
];

const INSIDE = [
  "src\\a.txt",
  "src/a.txt",
  ".\\src\\a.txt",
  "src\\..\\a.txt",
  "C:\\work\\proj\\src\\a.txt",
  "c:/WORK/Proj/src/a.txt",
  "C:src\\a.txt",
  "src\\..a.txt",
  "https://example.com/a",
  "a.txt",
];

describe("paths outside the project on Windows", () => {
  it.each(OUTSIDE)("%s is outside, in quotes, after a redirect and as an argument", (file) => {
    expect(outside("shell", { command: `cat '${file}'` })).toBeDefined();
    // In double quotes a shell reads `\\` as one `\`.
    expect(
      outside("shell", { command: `cat "${file.replace(/\\(?=\\|$)/g, "\\\\")}"` }),
    ).toBeDefined();
    expect(outside("shell", { command: `cat < '${file}'` })).toBeDefined();
    expect(outside("terminal_exec", { command: "cat", args: [file] })).toBeDefined();
    expect(outside("terminal_exec", { command: "ls", args: [], cwd: file })).toBeDefined();
  });

  it.each(INSIDE)("%s is inside", (file) => {
    expect(outside("shell", { command: `cat "${file}"` })).toBeUndefined();
    expect(outside("terminal_exec", { command: "cat", args: [file] })).toBeUndefined();
  });

  it("names the path as it was written", () => {
    expect(outside("shell", { command: 'cat "..\\other\\x.txt"' })).toBe("..\\other\\x.txt");
    expect(outside("shell", { command: 'cat "$HOME\\notes.txt"' })).toBe("$HOME\\notes.txt");
    expect(outside("shell", { command: 'cat "${HOME}\\notes.txt"' })).toBe("${HOME}\\notes.txt");
  });
});
