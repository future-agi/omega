import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { execGit } from "./git-exec.js";

vi.mock("./windows-access-rights.js", () => ({
  windowsSystemDirectory: () => process.env.TEST_SYSTEM_DIRECTORY,
}));

it("a call that is stopped does not fail another one in the same folder at the same moment", async () => {
  const repo = mkdtempSync(path.join(tmpdir(), "omega-git-exec-two-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const stop = new AbortController();
    const stopped = execGit(["diff"], { cwd: repo, timeoutMs: 30_000, signal: stop.signal });
    const other = execGit(["diff"], { cwd: repo, timeoutMs: 30_000 });
    stop.abort();
    await expect(stopped).rejects.toThrow("stopped");
    await expect(other).resolves.toBe("");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

describe("execGit", () => {
  const platform = process.platform;
  const root = mkdtempSync(path.join(tmpdir(), "omega-git-exec-"));
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: platform });
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it.skipIf(platform === "win32")(
    "on Windows also ends the git that the git on PATH started",
    async () => {
      mkdirSync(path.join(root, "System32"));
      writeFileSync(
        path.join(root, "System32", "taskkill.exe"),
        `#!/bin/sh\necho "$*" > '${root}/ended'\n`,
        { mode: 0o755 },
      );
      writeFileSync(
        path.join(root, "git"),
        `#!/bin/sh\necho $$ > '${root}/started'\nexec sleep 60\n`,
        { mode: 0o755 },
      );
      vi.stubEnv("TEST_SYSTEM_DIRECTORY", path.join(root, "System32"));
      vi.stubEnv("PATH", `${root}:${process.env.PATH}`);
      Object.defineProperty(process, "platform", { value: "win32" });
      const stop = new AbortController();
      const call = execGit(["version"], { cwd: root, timeoutMs: 30_000, signal: stop.signal });
      await vi.waitFor(() =>
        expect(readFileSync(path.join(root, "started"), "utf8")).toMatch(/^\d+\n$/u),
      );
      stop.abort();
      await expect(call).rejects.toThrow("stopped — git version");
      expect(readFileSync(path.join(root, "ended"), "utf8")).toBe(
        `/pid ${readFileSync(path.join(root, "started"), "utf8").trim()} /T /F\n`,
      );
    },
  );
});
