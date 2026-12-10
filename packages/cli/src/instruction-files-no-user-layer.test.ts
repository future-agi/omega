// The instruction loader with no home directory loads no user layer: the trust card's preview of a directory's own
// files (discoverInstructionFiles) opens and lists no user-home file, and needs no fake home path (which the bundle's
// load-site check would refuse as a node-executable site).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { discoverInstructionFiles } from "./chat/project-instructions.js";
import { loadInstructionFiles } from "./instruction-files.js";

describe("instruction files with no user layer", () => {
  let sandbox: string;
  let workspaceRoot: string;
  let home: string;
  let savedHome: string | undefined;

  beforeEach(() => {
    sandbox = mkdtempSync(path.join(tmpdir(), "omega-no-user-layer-"));
    workspaceRoot = path.join(sandbox, "workspace");
    home = path.join(sandbox, "home");
    mkdirSync(workspaceRoot, { recursive: true });
    mkdirSync(path.join(home, ".omega"), { recursive: true });
    writeFileSync(path.join(workspaceRoot, "AGENTS.md"), "workspace rules\n");
    writeFileSync(path.join(home, "AGENTS.md"), "home rules\n");
    writeFileSync(path.join(home, ".omega", "AGENTS.md"), "omega home rules\n");
    savedHome = process.env.HOME;
    process.env.HOME = home;
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    rmSync(sandbox, { recursive: true, force: true });
  });

  it("loads the workspace files and no user layer when no home directory is given", () => {
    const files = loadInstructionFiles({ workspaceRoot, cwd: workspaceRoot, trusted: true });
    expect(files.sources.some((source) => source.layer === "user")).toBe(false);
    expect(files.sources.some((source) => source.path.includes(home))).toBe(false);
    expect(files.sources.some((source) => source.path === "AGENTS.md" && source.included)).toBe(true);
  });

  it("the trust preview lists only the directory's own files while the home holds instruction files", () => {
    expect(discoverInstructionFiles(workspaceRoot)).toEqual(["AGENTS.md"]);
  });
});
