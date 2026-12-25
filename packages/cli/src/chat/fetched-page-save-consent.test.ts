import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox, createBaselineBashTools } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeFetchedPageFolder, mayKeepFetchedPage } from "./fetched-page-save-consent.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import type { PermissionProfile } from "./permission-profiles.js";

const PAGE = ".omega-artifacts/web-fetch/0f.json";
const cleanup: string[] = [];

afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Puts the machine's admin settings file at a path of its own, holding `content`; no such file when undefined. */
function adminFile(content?: string): void {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-page-save-"));
  cleanup.push(dir);
  const file = path.join(dir, "managed-settings.json");
  if (content !== undefined) writeFileSync(file, content);
  setManagedSettingsSystemPathForTests(file);
}

beforeEach(() => adminFile());

function keeps(input: Partial<Parameters<typeof mayKeepFetchedPage>[0]> = {}): boolean {
  return mayKeepFetchedPage({
    path: PAGE,
    mode: "default",
    profile: undefined,
    env: {},
    changesRefused: false,
    personIsThere: true,
    ...input,
  });
}

const profile = (tools?: PermissionProfile["tools"]): PermissionProfile => ({
  name: "team",
  description: "",
  source: "user",
  mode: "default",
  ...(tools !== undefined ? { tools } : {}),
});

describe("a fetched page that Omega keeps for itself", () => {
  it("is kept in every mode but plan, and not after the person refused changes here", () => {
    for (const mode of ["default", "auto-edit", "full-access"] as const) {
      expect(keeps({ mode }), mode).toBe(true);
      expect(keeps({ mode, changesRefused: true }), mode).toBe(false);
    }
    expect(keeps({ mode: "plan" })).toBe(false);
  });

  it("is kept in a run with nobody at the chat only in full access, as before", () => {
    expect(keeps({ personIsThere: false })).toBe(false);
    expect(keeps({ personIsThere: false, mode: "auto-edit" })).toBe(false);
    expect(keeps({ personIsThere: false, mode: "full-access" })).toBe(true);
  });

  it.each([
    ["denies file_write", { tools: { deny: ["file_write"] } }],
    ["asks about file_write", { tools: { ask: ["file_write"] } }],
    ["asks about writes in that folder", { tools: { ask: ["file_write:.omega-artifacts/*"] } }],
    ["denies every tool", { tools: { deny: ["*"] } }],
  ])("is not kept where the admin file %s", (_label, settings) => {
    adminFile(JSON.stringify(settings));
    for (const mode of ["default", "full-access"] as const) expect(keeps({ mode }), mode).toBe(false);
  });

  it("follows the mode the admin file allows", () => {
    adminFile(JSON.stringify({ modes: { disableBypassMode: true } }));
    expect(keeps({ mode: "full-access" })).toBe(true); // the gate works in the default mode then
    expect(keeps({ mode: "full-access", personIsThere: false })).toBe(false);
    adminFile(JSON.stringify({ modes: { allowedModes: ["plan"] } }));
    expect(keeps()).toBe(false);
  });

  it("is not kept when the admin file cannot be read as settings, and is when it names other tools", () => {
    adminFile("{ not json");
    expect(keeps()).toBe(false);
    adminFile(JSON.stringify({ tools: { ask: ["shell", "web_fetch"] } }));
    expect(keeps()).toBe(true);
  });

  it("follows the permission profile's rules too", () => {
    expect(keeps({ profile: profile({ ask: ["file_write"] }) })).toBe(false);
    expect(keeps({ profile: profile({ deny: ["file_write"] }) })).toBe(false);
    expect(keeps({ profile: profile() })).toBe(true);
  });
});

describe("the folder of such a page", () => {
  function workspace(): string {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-page-folder-"));
    cleanup.push(dir);
    mkdirSync(path.join(dir, "src"));
    writeFileSync(path.join(dir, "src", "mine.txt"), "mine");
    return dir;
  }

  it("is made with a file that keeps it out of git, and a person's own such file stays", () => {
    const at = workspace();
    expect(makeFetchedPageFolder(at, PAGE)).toBe(true);
    const ignore = path.join(at, ".omega-artifacts", ".gitignore");
    expect(readFileSync(ignore, "utf8")).toMatch(/^\*$/mu);
    const search = path.join(at, ".omega-artifacts", ".ignore");
    expect(readFileSync(search, "utf8")).toBe("!*\n");
    writeFileSync(ignore, "# mine\n");
    rmSync(search);
    expect(makeFetchedPageFolder(at, PAGE)).toBe(true);
    expect(readFileSync(ignore, "utf8")).toBe("# mine\n");
    expect(existsSync(search)).toBe(false); // git would show it beside a person's own file
  });

  it.skipIf(spawnSync("rg", ["--version"]).status !== 0)("stays open to the model's search with ripgrep, and git does not see it", async () => {
    const at = workspace();
    execFileSync("git", ["init", "-q"], { cwd: at });
    expect(makeFetchedPageFolder(at, PAGE)).toBe(true);
    writeFileSync(path.join(at, PAGE), "a word of the page\n");
    const sandbox = new LocalSandbox({ mode: "local", root: at, confineShell: "off", env: { PATH: process.env.PATH ?? "" } });
    const tools = createBaselineBashTools({ loginShell: false });
    const run = async (name: string, input: Record<string, string>): Promise<unknown> =>
      await tools.find((tool) => tool.name === name)?.execute(input, { sandbox, runId: "r", agentId: "a", turn: 1 } as never);
    const folder = path.posix.dirname(PAGE);
    expect(await run("grep", { pattern: "word of", path: folder })).toMatchObject({ engine: "ripgrep", matchCount: 1 });
    expect(await run("find_files", { name: "*.json", path: folder })).toMatchObject({ engine: "ripgrep", count: 1 });
    const seen = execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: at, encoding: "utf8" });
    expect(seen).toBe("?? src/mine.txt\n");
  });

  it("is refused when a link or a file stands in its place, and nothing is written", () => {
    const linked = workspace();
    symlinkSync("src", path.join(linked, ".omega-artifacts"));
    const inner = workspace();
    mkdirSync(path.join(inner, ".omega-artifacts"));
    symlinkSync("../src", path.join(inner, ".omega-artifacts", "web-fetch"));
    const outside = workspace();
    symlinkSync(tmpdir(), path.join(outside, ".omega-artifacts"));
    const file = workspace();
    writeFileSync(path.join(file, ".omega-artifacts"), "a file");
    for (const at of [linked, inner, outside, file]) {
      expect(makeFetchedPageFolder(at, PAGE)).toBe(false);
      expect(readdirSync(path.join(at, "src"))).toEqual(["mine.txt"]);
    }
  });

  it("is refused when a link has the page's own name", () => {
    const at = workspace();
    expect(makeFetchedPageFolder(at, PAGE)).toBe(true);
    symlinkSync("../../src/mine.txt", path.join(at, PAGE));
    expect(makeFetchedPageFolder(at, PAGE)).toBe(false);
  });

  it("is no other folder", () => {
    const at = workspace();
    for (const page of ["src/a.html", "../a.html", ".omega-artifacts/../src/a.html", "a.html"])
      expect(makeFetchedPageFolder(at, page), page).toBe(false);
    expect(existsSync(path.join(at, "src", "a.html"))).toBe(false);
  });
});
