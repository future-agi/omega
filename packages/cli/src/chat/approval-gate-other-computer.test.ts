/** Whether a command leaves the workspace is decided from the text of a path on another computer. A Windows disk, on every system. */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import type { ToolApprovalRequest } from "@omega/core";

// Another package's source, which the types of this one do not reach.
const disk = vi.hoisted(
  () => new URL("../../../core/src/windows-disk.test-helper.ts", import.meta.url).href,
);
vi.mock("node:path", async (original) => {
  const { win32 } = await original<typeof import("node:path")>();
  return { ...win32, default: win32 };
});
vi.mock("node:fs", async (original) => {
  const { onWindowsDisk } = await import(disk);
  return onWindowsDisk(await original<object>());
});

import { outsideWorkspacePathForWorkspace } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";

const { asked, drive } = (await import(disk)) as { asked: string[]; drive: string };
const platform = process.platform;
const root = "C:\\project";
mkdirSync(root);
writeFileSync(`${root}\\a.txt`, "text\n");

const outside = (toolName: "shell" | "terminal_exec", args: Record<string, unknown>) =>
  outsideWorkspacePathForWorkspace(
    asBuiltInCall({
      id: "approval",
      callId: "call",
      toolName: toolName as ToolApprovalRequest["toolName"],
      reason: "test approval",
      arguments: args as ToolApprovalRequest["arguments"],
    }),
    root,
  );

beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "win32" });
  asked.length = 0;
});
afterAll(() => {
  Object.defineProperty(process, "platform", { value: platform });
  rmSync(drive, { recursive: true, force: true });
});

it.each([
  "cat //192.0.2.1/share/x",
  'cat "//192.0.2.1/share/a b"',
  "cat //?/UNC/192.0.2.1/share/x",
  "echo x > //192.0.2.1/share/x",
  "cat < //192.0.2.1/share/x",
  "cd //192.0.2.1/share && ls",
  "git -C //192.0.2.1/share status",
  "grep x //192.0.2.1/share/x",
])("%s leaves the workspace", (command) => {
  expect(outside("shell", { command })).toContain("192.0.2.1");
  expect(asked).toEqual([]);
});

it("the working directory and the arguments of a program leave it too", () => {
  expect(outside("shell", { command: "ls", cwd: "\\\\192.0.2.1\\share" })).toContain("192.0.2.1");
  expect(outside("terminal_exec", { command: "cat", args: ["\\\\192.0.2.1\\share\\x"] })).toContain(
    "192.0.2.1",
  );
  expect(
    outside("terminal_exec", { command: "grep", args: ["x", "//192.0.2.1/share/x"] }),
  ).toContain("192.0.2.1");
  expect(asked).toEqual([]);
});

it.each(["cat '//?/C:/other/x'", "cat '//./C:/other/a b(1)'", "cat //?/C:/other/x"])(
  "%s leaves the workspace",
  (command) => {
    expect(outside("shell", { command })).toContain("C:/other");
    expect(outside("shell", { command: "ls", cwd: "//?/C:/other" })).toContain("C:/other");
    expect(asked).toEqual([]);
  },
);

it("a web address, an expression and a file of the workspace do not", () => {
  for (const command of [
    "git clone https://192.0.2.1/x.git",
    "curl https://192.0.2.1/x",
    "awk '//{print}' a.txt",
    "sed -n '//s/a*/b/p' a.txt",
    "sed -n '//s/a/b/p' a.txt",
    "sed -n -e '//s/a/(b)/p' a.txt",
    "grep '//host/share/(a b)' a.txt",
    "perl -ne '//s/a*/b/p' a.txt",
    "cat C:/project/a.txt",
  ]) {
    expect(outside("shell", { command }), command).toBeUndefined();
  }
  expect(asked).toEqual([]);
});
