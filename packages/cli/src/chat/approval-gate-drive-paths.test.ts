/** Git Bash writes `C:\\work` as `/c/work`: a path inside the project is no path outside it for that. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ToolApprovalRequest } from "@omega/core";
import { afterAll, describe, expect, it } from "vitest";
import { outsideWorkspacePathForWorkspace } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";

const top = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega-drive-paths-")));
const root = path.join(top, "project");
mkdirSync(path.join(root, "src"), { recursive: true });
mkdirSync(path.join(top, "other"));
writeFileSync(path.join(root, "src", "a.js"), "");
writeFileSync(path.join(top, "other", "b.js"), "");
symlinkSync(path.join(top, "other"), path.join(root, "link"), "junction");
afterAll(() => rmSync(top, { recursive: true, force: true, maxRetries: 5 }));

/** `ROOT`: the project as Git Bash writes it, `TOP`: the folder above it, `DRIVE`: the project as `C:/...`. */
const outside = (line: string): boolean => {
  const drive = (folder: string) => folder.replaceAll("\\", "/");
  const bash = (folder: string) =>
    drive(folder).replace(/^([A-Z]):/i, (_, letter: string) => `/${letter.toLowerCase()}`);
  const command = line
    .replaceAll("DRIVE", drive(root))
    .replaceAll("ROOT", bash(root))
    .replaceAll("TOP", bash(top));
  const request = asBuiltInCall({
    toolCallId: "call",
    toolName: "shell",
    arguments: { command },
  } as unknown as ToolApprovalRequest);
  return outsideWorkspacePathForWorkspace(request, root) !== undefined;
};

describe("a path as Git Bash writes it", () => {
  it.each([
    "cat ROOT/src/a.js",
    "cat DRIVE/src/a.js",
    "ls ROOT",
    "ls ROOT/",
    "cd ROOT && npm test",
    'cat "ROOT/src/a.js"',
    "cat ROOT/src/new.js",
    "node --config=ROOT/src/a.js",
  ])("inside the project: %s", (line) => {
    expect(outside(line)).toBe(false);
  });

  it.each([
    "cat TOP/other/b.js",
    "cat ROOT/../other/b.js",
    "cat ROOT/link/b.js",
    "ls TOP",
    "ls /",
    "cat /etc/hosts",
    "echo x > TOP/new.txt",
  ])("outside the project: %s", (line) => {
    expect(outside(line)).toBe(true);
  });

  it.runIf(process.platform === "win32")("a drive alone is outside", () => {
    expect(outside("ls /c")).toBe(true);
    expect(outside("ls /c/")).toBe(true);
    expect(outside("cat /z/project/src/a.js")).toBe(true);
    expect(outside("cat //localhost/c$/x")).toBe(true);
  });
});
