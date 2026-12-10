// Startup owns .omega hygiene even when the project key is kept and no browser is opened.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { signInGuardInstalled, signInGuardNodeOption } from "../../../../scripts/lib/no-sign-in-guard.mjs";
import {
  ensureOmegaDirGitignore, ensureWorkspaceOmegaDirGitignore, OMEGA_DIR_GITIGNORE_CONTENT
} from "../chat/omega-dir-gitignore.js";
import { parseStudioDevArgs, type StudioDevArgs } from "./dev-command.js";
import {
  ensureOmegaIgnored, omegaGitignoreHidesStudioFiles, OMEGA_GITIGNORE, projectStudioKey, STUDIO_KEY_FILE,
  type StudioProjectKey
} from "./dev-key.js";
import { removeStaleStudioOpenPage, STUDIO_OPEN_FILE } from "./dev-open.js";
import { startStudioDev, type StudioDevHandle } from "./dev-start.js";

// Core's keyless setup installs the in-process sign-in guard AND appends its Node-child preload.
// These synthetic projects exercise the real protected worker, which must refuse every preload (L06).
// Remove ONLY that exact test-owned suffix for this file; keep the in-process guard/report hooks and
// every other startup option. Descendant preload coverage is intentionally absent for these fixtures.
// Restore the exact original environment after the file; no product code filters a forbidden option.
let guardedNodeOptions: string | undefined;
beforeAll(() => {
  guardedNodeOptions = process.env.NODE_OPTIONS;
  expect(signInGuardInstalled()).toBe(true);
  const guard: string = signInGuardNodeOption();
  if (guardedNodeOptions === guard) delete process.env.NODE_OPTIONS;
  else if (guardedNodeOptions?.endsWith(` ${guard}`)) process.env.NODE_OPTIONS = guardedNodeOptions.slice(0, -guard.length - 1);
  else throw new Error("SETUP_FAILURE: expected the exact test sign-in guard preload suffix");
});
afterAll(() => {
  if (guardedNodeOptions === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = guardedNodeOptions;
});

// Exact historical bytes from chat/omega-dir-gitignore.ts, whose legacy constant is intentionally private.
const LEGACY_IGNORE: string = [
  "# Written by Omega. Everything in .omega/ is private runtime state (chat transcripts, memory,",
  "# permissions, history, caches) and is ignored by default, so `git add -A` never commits it.",
  "# Shareable project files are re-included below. Omega never rewrites this file: edit it freely,",
  "# e.g. add `!/chat.config.json` to share the project chat config with your team.",
  "/*",
  "!/team-policy.md",
  "!/skills/",
  "!/agents/",
  "!/slash-commands/",
  "!/first-run.json",
  "!/first-run-evidence.json",
  "!/framework/",
  ""
].join("\n");
const PARTIAL_WARNING: string = "Warning: .omega/.gitignore does not ignore everything in .omega/, so Studio's key and conversations there could be committed to git. Add a line containing * to it.";
const dirs: string[] = [];
const handles: StudioDevHandle[] = [];

afterEach(async (): Promise<void> => {
  try {
    await Promise.all(handles.splice(0).map((handle: StudioDevHandle): Promise<void> => handle.close()));
  } finally {
    dirs.splice(0).forEach((dir: string): void => { rmSync(dir, { recursive: true, force: true }); });
    vi.unstubAllEnvs();
  }
});

async function temp(): Promise<string> {
  const root: string = realpathSync(await mkdtemp(path.join(tmpdir(), "omega-dev-hygiene-")));
  dirs.push(root);
  return root;
}

async function project(): Promise<string> {
  const root: string = await temp();
  writeFileSync(path.join(root, "workflow.mjs"), "export const workflow = { id: 'k', name: 'K', nodes: [{ id: 'input', kind: 'input' }], edges: [] };\n");
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [{ id: "k", kind: "workflow", module: "./workflow.mjs", export: "workflow" }] }));
  return root;
}

function devArgs(root: string, noOpen: boolean = true): StudioDevArgs {
  return parseStudioDevArgs(["--project", root, "--port", "0", "--reload", "off", ...(noOpen ? ["--no-open"] : [])], root, {});
}

async function start(args: StudioDevArgs, lines: string[] = []): Promise<StudioDevHandle> {
  const handle: StudioDevHandle = await startStudioDev(args, { print: (line: string): void => { lines.push(line); } });
  handles.push(handle);
  return handle;
}

async function close(handle: StudioDevHandle): Promise<void> {
  await handle.close();
  handles.splice(handles.indexOf(handle), 1);
}

function git(root: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: root,
      XDG_CONFIG_HOME: root,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: path.join(root, "absent-global.gitconfig")
    }
  });
}

describe(".omega startup hygiene", (): void => {
  it("T1: git add -A never stages the real key or conversation store on a fresh project", async (): Promise<void> => {
    const root: string = await project();
    git(root, "init");
    git(root, "config", "--local", "user.name", "Studio Hygiene Fixture");
    git(root, "config", "--local", "user.email", "studio-hygiene@example.invalid");
    const args: StudioDevArgs = devArgs(root);
    const handle: StudioDevHandle = await start(args);
    await close(handle);

    expect(args.open).toBe(false);
    expect(lstatSync(path.join(root, STUDIO_KEY_FILE)).isFile()).toBe(true);
    expect(path.relative(root, args.storePath).startsWith(`.omega${path.sep}`)).toBe(true);
    expect(lstatSync(args.storePath).isFile()).toBe(true);
    git(root, "add", "-A");
    const staged: string[] = git(root, "diff", "--cached", "--name-only", "-z").split("\0").filter((file: string): boolean => file !== "");
    expect(staged).toContain("workflow.mjs");
    expect(staged).toContain("omega.studio.json");
    expect(staged.filter((file: string): boolean => file.startsWith(".omega/"))).toEqual([]);
  }, 60_000);

  it("T2: a kept key does not prevent recreating a deleted ignore file on the next start", async (): Promise<void> => {
    const root: string = await project();
    const original: StudioProjectKey = projectStudioKey(root);
    const ignore: string = path.join(root, OMEGA_GITIGNORE);
    rmSync(ignore);
    expect(existsSync(ignore)).toBe(false);
    const handle: StudioDevHandle = await start(devArgs(root));
    expect(handle.key.origin).toBe("kept");
    expect(handle.key.key).toBe(original.key);
    expect(existsSync(ignore)).toBe(true);
    expect(readFileSync(ignore, "utf8")).toBe(OMEGA_DIR_GITIGNORE_CONTENT);
  }, 60_000);

  const userFiles: Array<[string, boolean]> = [
    ["mine\n", true],
    ["*\n!studio.key\n", true],
    ["*\n!*.key\n", true],
    ["*\n!STUDIO.KEY\n", true],
    ["/*\n!/agents/*.json\n", false],
    ["*\n", false]
  ];
  it.each(userFiles)("T3: preserves user ignore bytes %j and warns exactly when partial (%s)", async (text: string, warns: boolean): Promise<void> => {
    const root: string = await project();
    const ignore: string = path.join(root, OMEGA_GITIGNORE);
    mkdirSync(path.dirname(ignore), { recursive: true });
    writeFileSync(ignore, text);
    const lines: string[] = [];
    await start(devArgs(root), lines);
    expect(readFileSync(ignore).equals(Buffer.from(text, "utf8"))).toBe(true);
    expect(lines).toEqual(warns ? [PARTIAL_WARNING] : []);
  }, 60_000);

  const noBrowserModes: Array<[string, boolean]> = [["--no-open", true], ["BROWSER=none", false]];
  it.each(noBrowserModes)("T4: removes a leftover page before returning from start with %s", async (_mode: string, noOpen: boolean): Promise<void> => {
    const root: string = await project();
    const file: string = path.join(root, STUDIO_OPEN_FILE);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "stale forwarding page\n", { mode: 0o600 });
    expect(lstatSync(file).mode & 0o777).toBe(0o600);
    if (!noOpen) vi.stubEnv("BROWSER", "none");
    const args: StudioDevArgs = devArgs(root, noOpen);
    expect(args.open).toBe(!noOpen);
    await start(args);
    expect(existsSync(file)).toBe(false);
  }, 60_000);

  it("T4: removes a stale page symlink without changing its target and tolerates absence", async (): Promise<void> => {
    const root: string = await temp();
    const file: string = path.join(root, STUDIO_OPEN_FILE);
    const target: string = path.join(root, "keep.txt");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(target, "keep this target\n");
    symlinkSync(target, file);
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    removeStaleStudioOpenPage(root);
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("keep this target\n");
    removeStaleStudioOpenPage(root);
  });

  it("T5: ensures the ignore file exists before any store and keeps it on a second call", async (): Promise<void> => {
    const root: string = await temp();
    expect(existsSync(path.join(root, ".omega"))).toBe(false);
    expect(ensureOmegaIgnored(root)).toBe("written");
    const ignore: string = path.join(root, OMEGA_GITIGNORE);
    expect(readFileSync(ignore, "utf8")).toBe(OMEGA_DIR_GITIGNORE_CONTENT);
    expect(ensureOmegaIgnored(root)).toBe("kept-covers-all");
    expect(readFileSync(ignore, "utf8")).toBe(OMEGA_DIR_GITIGNORE_CONTENT);
  });

  it("T5: keeps a partial ignore unchanged and never follows an ignore symlink", async (): Promise<void> => {
    const root: string = await temp();
    const ignore: string = path.join(root, OMEGA_GITIGNORE);
    const target: string = path.join(root, "keep-ignore.txt");
    mkdirSync(path.dirname(ignore), { recursive: true });
    writeFileSync(ignore, "mine\n");
    expect(ensureOmegaIgnored(root)).toBe("kept-partial");
    expect(readFileSync(ignore, "utf8")).toBe("mine\n");
    rmSync(ignore);
    writeFileSync(target, "*\n");
    symlinkSync(target, ignore);
    expect(ensureOmegaIgnored(root)).toBe("kept-partial");
    expect(lstatSync(ignore).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("*\n");
  });

  it("T5: repairs known legacy bytes without reporting an existing file as newly written", async (): Promise<void> => {
    const root: string = await temp();
    const ignore: string = path.join(root, OMEGA_GITIGNORE);
    mkdirSync(path.dirname(ignore), { recursive: true });
    writeFileSync(ignore, LEGACY_IGNORE);
    expect(ensureOmegaIgnored(root)).toBe("kept-covers-all");
    expect(readFileSync(ignore, "utf8")).toBe(OMEGA_DIR_GITIGNORE_CONTENT);
  });

  it("T5: keeps a non-regular ignore path and reports partial coverage", async (): Promise<void> => {
    const root: string = await temp();
    const ignore: string = path.join(root, OMEGA_GITIGNORE);
    mkdirSync(ignore, { recursive: true });
    expect(ensureOmegaIgnored(root)).toBe("kept-partial");
    expect(lstatSync(ignore).isDirectory()).toBe(true);
  });

  const coverageCases: Array<[string, boolean]> = [
    ["", false],
    ["\n \t\n# only a comment\n", false],
    ["mine\n", false],
    ["*\n", true],
    ["/*\n", true],
    ["**\n", true],
    ["/**\n", true],
    [" \t* \t\n", false],
    ["*\n!studio\\.key\n", false],
    ["*\n!STUDIO.KEY\n", false],
    ["*\n!/Studio/\n", false],
    ["# explanation\n\n*\n# ! is only a comment\n", true],
    ["  # indented comment\r\n\r\n/**\r\n", false],
    ["*\n!studio.key\n", false],
    ["!studio.key\n*\n", false],
    ["*\n  !studio.key\n", false],
    ["*\n!/studio.key\n", false],
    ["*\n!studio-open.html\n", false],
    ["*\n!/studio-open.html\n", false],
    ["*\n!studio/\n", false],
    ["*\n!/studio/conversations.sqlite\n", false],
    ["*\n!*.key\n", false],
    ["*\n!/*.key\n", false],
    ["*\n!studio?key\n", false],
    ["*\n!/[s]tudio/\n", false],
    ["*\n!**/studio.key\n", false],
    ["*\n!agent*/safe.json\n", false],
    ["/*\n!/agents/*.json\n", true],
    ["/*\n!agents/?.json\n", true],
    ["/*\n!/agents/[ab].json\n", true],
    ["*\n!/team-policy.md\n!/skills/**\n", true],
    ["*\n!/studio-notes.md\n", true],
    ["*\n!/agents/studio.key\n", true],
    ["*\n!\n", false],
    ["*\t\n", false],
    ["*\n!studio.key\r", false],
    ["*\n!studio.key\u0000suffix\n", false],
    ["/*\n!/agents/\n/agents/*\n!/agents/team\\ lead.json\n", true],
    ["studio.*\n", false],
    ["* # not an exact wildcard\n", false],
    ["/**/\n", false],
    ["# *\n", false],
    [OMEGA_DIR_GITIGNORE_CONTENT, true],
    [LEGACY_IGNORE, true]
  ];
  it.each(coverageCases)("T5: Studio file coverage of %j is %s", (text: string, expected: boolean): void => {
    expect(omegaGitignoreHidesStudioFiles(text)).toBe(expected);
  });

  // Differential: whenever the check says a file keeps Studio's entries out of git, real `git add -A` agrees.
  const gitCases: Array<[string, boolean, boolean]> = [
    [OMEGA_DIR_GITIGNORE_CONTENT, false, true],
    [LEGACY_IGNORE, false, true],
    ["*\n", false, true],
    ["/*\n!/agents/\n/agents/*\n!/agents/team\\ lead.json\n", false, true],
    ["*\n!/team-policy.md\n!/skills/**\n", true, true],
    ["*\n!STUDIO.KEY\n", true, false],
    ["*\t\n", false, false],
    ["*\n!studio.key\r", false, false],
    ["*\n!studio\\.key\n", false, false]
  ];
  it.each(gitCases)("T8: %j is judged to hide Studio files (core.ignoreCase %s): %s", (text: string, _ignoreCase: boolean, hides: boolean): void => {
    expect(omegaGitignoreHidesStudioFiles(text)).toBe(hides);
  });
  it.each(gitCases.filter(([, , hides]: [string, boolean, boolean]): boolean => hides))(
    "T8: git add -A stages no Studio entry under %j (core.ignoreCase %s)",
    async (text: string, ignoreCase: boolean): Promise<void> => {
      const root: string = await temp();
      git(root, "init");
      git(root, "config", "--local", "core.ignoreCase", ignoreCase ? "true" : "false");
      mkdirSync(path.join(root, ".omega", "studio"), { recursive: true });
      writeFileSync(path.join(root, OMEGA_GITIGNORE), text);
      for (const name of ["studio.key", "studio-open.html", "studio/studio.sqlite"]) writeFileSync(path.join(root, ".omega", name), "fixture\n");
      writeFileSync(path.join(root, "keep.txt"), "kept\n");
      git(root, "add", "-A");
      const staged: string[] = git(root, "diff", "--cached", "--name-only", "-z").split("\0").filter((file: string): boolean => file !== "");
      expect(staged).toContain("keep.txt");
      expect(staged.filter((file: string): boolean => file.startsWith(".omega/studio"))).toEqual([]);
    }, 30_000);

  it("T6: chat's canonical ignore survives dev startup without a warning", async (): Promise<void> => {
    const root: string = await project();
    const ignore: string = path.join(root, OMEGA_GITIGNORE);
    expect(ensureOmegaDirGitignore(path.join(root, ".omega"))).toBe(true);
    expect(readFileSync(ignore, "utf8")).toBe(OMEGA_DIR_GITIGNORE_CONTENT);
    const lines: string[] = [];
    await start(devArgs(root), lines);
    expect(lines).toEqual([]);
    expect(readFileSync(ignore, "utf8")).toBe(OMEGA_DIR_GITIGNORE_CONTENT);
  }, 60_000);

  it("T7: dev before chat keeps canonical bytes and stages no private .omega paths", async (): Promise<void> => {
    const root: string = await project();
    git(root, "init");
    const args: StudioDevArgs = devArgs(root);
    const handle: StudioDevHandle = await start(args);
    await close(handle);
    const ignore: string = path.join(root, OMEGA_GITIGNORE);
    expect(readFileSync(ignore, "utf8")).toBe(OMEGA_DIR_GITIGNORE_CONTENT);
    expect(ensureWorkspaceOmegaDirGitignore(root)).toBe(false);
    expect(readFileSync(ignore, "utf8")).toBe(OMEGA_DIR_GITIGNORE_CONTENT);
    expect(lstatSync(path.join(root, STUDIO_KEY_FILE)).isFile()).toBe(true);
    expect(lstatSync(args.storePath).isFile()).toBe(true);
    // This fixture creates runtime files only, not any of the canonical shareable entries.
    git(root, "add", "-A");
    const staged: string[] = git(root, "diff", "--cached", "--name-only", "-z").split("\0").filter((file: string): boolean => file !== "");
    expect(staged).toContain("workflow.mjs");
    expect(staged).toContain("omega.studio.json");
    expect(staged.filter((file: string): boolean => file.startsWith(".omega/"))).toEqual([]);
  }, 60_000);
});
