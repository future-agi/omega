import { describe, expect, it } from "vitest";
import { resolveSupportedShell, shellInvocationArgv } from "./shell-invocation.js";

describe("resolveSupportedShell", () => {
  it("uses ComSpec with cmd's explicit command-line flags on Windows", () => {
    const shell = resolveSupportedShell("win32", { ComSpec: "C:\\Windows\\System32\\cmd.exe" });
    expect(shell).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c"],
      description: "C:\\Windows\\System32\\cmd.exe /d /s /c",
    });
    expect(shellInvocationArgv("echo hello", "win32", { ComSpec: "cmd.exe" })).toEqual([
      "cmd.exe",
      "/d",
      "/s",
      "/c",
      "echo hello",
    ]);
  });

  it("falls back to cmd.exe when Windows has no ComSpec", () => {
    expect(resolveSupportedShell("win32", {})).toMatchObject({
      command: "cmd.exe",
      args: ["/d", "/s", "/c"],
    });
  });

  it("keeps bash login and non-login modes on POSIX hosts", () => {
    expect(resolveSupportedShell("darwin", {}, true)).toMatchObject({
      command: "bash",
      args: ["-lc"],
    });
    expect(resolveSupportedShell("linux", {}, false)).toMatchObject({
      command: "bash",
      args: ["-c"],
    });
  });
});
