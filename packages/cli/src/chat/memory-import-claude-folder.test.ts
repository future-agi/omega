/**
 * Where `/import claude memory` looks. Claude Code names a project's folder after its git repository, with a dash for
 * every character of the path but ASCII letters and digits, so subfolders and worktrees share one memory.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inspectAutoMemorySources } from "./memory-import-surface.js";

let base: string;
let home: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-claude-folder-")));
  home = path.join(base, "home");
  mkdirSync(home);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function folder(...parts: readonly string[]): string {
  const made = path.join(base, ...parts);
  mkdirSync(made, { recursive: true });
  return made;
}

/** One memory file in the folder `name` under `claudeHome`. */
function remember(name: string, claudeHome = path.join(home, ".claude")): void {
  const memory = path.join(claudeHome, "projects", name, "memory");
  mkdirSync(memory, { recursive: true });
  writeFileSync(path.join(memory, "MEMORY.md"), "- Run the targeted check first.\n");
}

/** The name as Claude Code writes it, spelled out one character at a time. */
const nameOf = (directory: string): string =>
  Array.from({ length: directory.length }, (_, at) => {
    const character = directory.charAt(at);
    return /^[a-zA-Z0-9]$/.test(character) ? character : "-";
  }).join("");

async function found(workspace: string, env: NodeJS.ProcessEnv = {}) {
  const { claude } = await inspectAutoMemorySources(workspace, { HOME: home, ...env });
  return { status: claude.status, files: claude.fileCount, directory: claude.directory };
}

describe("the folder Claude Code keeps a project's memory in", () => {
  it.each(["my.app", "my_app", "my app", "caf\u00e9+tea@home"])("is found for %s", async (name) => {
    const project = folder(name);
    remember(nameOf(project));
    expect(await found(project)).toEqual({
      status: "present",
      files: 1,
      directory: ["~", ".claude", "projects", nameOf(project), "memory"].join("/"),
    });
  });

  it("is the repository's, from a subfolder and from a worktree", async () => {
    const repository = folder("team.repo");
    const subfolder = folder("team.repo", "packages", "cli");
    folder("team.repo", ".git", "worktrees", "fix_one");
    writeFileSync(path.join(repository, ".git", "worktrees", "fix_one", "commondir"), "../..\n");
    const worktree = folder("trees", "fix_one");
    const gitDir = path.join(repository, ".git", "worktrees", "fix_one");
    writeFileSync(path.join(worktree, ".git"), `gitdir: ${gitDir}\n`);
    remember(nameOf(repository));
    for (const workspace of [repository, subfolder, worktree])
      expect(await found(workspace), workspace).toMatchObject({ status: "present", files: 1 });
  });

  it("is a submodule's own, not that of the repository around it", async () => {
    const outer = folder("outer");
    folder("outer", ".git", "modules", "inner");
    const inner = folder("outer", "inner");
    writeFileSync(path.join(inner, ".git"), "gitdir: ../.git/modules/inner\n");
    remember(nameOf(outer));
    expect(await found(inner)).toMatchObject({ status: "missing", files: 0 });
    remember(nameOf(inner));
    expect(await found(inner)).toMatchObject({ status: "present", files: 1 });
  });

  it("is the workspace's own where only that one has a memory, also under its earlier name", async () => {
    folder("repo", ".git");
    const subfolder = folder("repo", "api_v2");
    remember(subfolder.replaceAll(path.sep, "-").replaceAll(":", "-"));
    if (process.platform !== "win32")
      expect(await found(subfolder)).toMatchObject({ status: "present", files: 1 });
    remember(nameOf(subfolder));
    expect(await found(subfolder)).toMatchObject({ status: "present", files: 1 });
  });

  it("is found by its beginning when the name was cut, and only when one folder fits", async () => {
    const project = folder("a".repeat(90), "b".repeat(90), "c".repeat(60));
    const cut = nameOf(project).slice(0, 200);
    remember(`${cut}-1x2y3z`);
    expect(await found(project)).toMatchObject({ status: "present", files: 1 });
    remember(`${cut}-9z8y7x`);
    expect(await found(project)).toMatchObject({ status: "missing", files: 0 });
  });

  it("is under CLAUDE_CONFIG_DIR when that is set", async () => {
    const project = folder("my.app");
    const claudeHome = folder("claude-home");
    remember(nameOf(project), claudeHome);
    expect(await found(project)).toMatchObject({ status: "missing" });
    expect(await found(project, { CLAUDE_CONFIG_DIR: claudeHome })).toMatchObject({
      status: "present",
      files: 1,
      directory: `${claudeHome}/projects/${nameOf(project)}/memory`,
    });
  });
});
