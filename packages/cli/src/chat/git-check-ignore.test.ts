import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitCheckIgnoredPaths, withoutGitIgnoredEntries } from "./git-check-ignore.js";
import { listMentionPathEntries } from "./input-completion.js";
import { resolveFileMentions } from "./input-workflow.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";

describe("git check-ignore for @ mentions", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-git-ignore-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const gitRepo = (): void => {
    execFileSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(path.join(root, ".gitignore"), "build/\n*.log\n");
    mkdirSync(path.join(root, "build"));
    writeFileSync(path.join(root, "build", "out.js"), "built-marker\n");
    writeFileSync(path.join(root, "app.log"), "log-marker\n");
    writeFileSync(path.join(root, "kept.txt"), "kept-marker\n");
  };

  it("reports the ignored paths, a directory with or without its trailing slash", async () => {
    gitRepo();
    const ignored = await gitCheckIgnoredPaths(root, [
      "build",
      "build/",
      "app.log",
      "kept.txt",
      "sub/x.log",
    ]);
    expect([...ignored].sort()).toEqual(["app.log", "build", "build/", "sub/x.log"]);
  });

  it("returns nothing when no path is ignored (git exits 1)", async () => {
    gitRepo();
    expect((await gitCheckIgnoredPaths(root, ["kept.txt"])).size).toBe(0);
  });

  it("fails open outside a git repository (git exits 128)", async () => {
    writeFileSync(path.join(root, "app.log"), "x\n");
    expect((await gitCheckIgnoredPaths(root, ["app.log"])).size).toBe(0);
  });

  it("fails open when git is not installed", async () => {
    gitRepo();
    const savedPath = process.env.PATH;
    process.env.PATH = path.join(root, "no-bin");
    try {
      expect((await gitCheckIgnoredPaths(root, ["app.log"])).size).toBe(0);
    } finally {
      process.env.PATH = savedPath;
    }
  });

  it("hides ignored entries from the @ list, but a typed path is still attached", async () => {
    gitRepo();
    const sandbox = new LocalSandbox(chatSandboxPolicy(root));
    const listFiles = (rel: string): Promise<readonly string[]> => sandbox.listFiles(rel);
    const shown = await withoutGitIgnoredEntries(
      root,
      ".",
      await listMentionPathEntries(".", listFiles),
    );
    expect(shown.map((e) => e.name)).not.toContain("app.log");
    expect(shown.map((e) => e.name)).not.toContain("build");
    expect(shown.map((e) => e.name)).toContain("kept.txt");
    const inBuild = await withoutGitIgnoredEntries(
      root,
      "build/",
      await listMentionPathEntries("build/", listFiles),
    );
    expect(inBuild).toEqual([]);

    const resolved = await resolveFileMentions("see @build/out.js and @app.log", sandbox);
    expect(resolved.input).toContain("built-marker");
    expect(resolved.input).toContain("log-marker");
  });
});
