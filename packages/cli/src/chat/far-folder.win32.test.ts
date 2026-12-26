/** Which links of a folder lead to another computer as soon as a chat starts there, on a real Windows computer. The links are read and not followed. */
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { farNamesOf } from "./far-folder.js";

const SHARE = "\\\\srv.invalid\\share";
let root = "";
const links: string[] = [];
const link = (name: string, to: string, kind: "file" | "dir" = "file"): void => {
  const at = path.join(root, name);
  mkdirSync(path.dirname(at), { recursive: true });
  symlinkSync(to, at, kind);
  links.push(at);
};

describe.runIf(process.platform === "win32")("a folder on Windows", () => {
  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega-far-folder-")));
  });
  afterEach(() => {
    for (const at of links.splice(0)) {
      try {
        unlinkSync(at);
      } catch {
        rmdirSync(at);
      }
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  it("names each link that the start would follow there, also through another link", () => {
    link("AGENTS.md", `${SHARE}\\AGENTS.md`);
    link("CLAUDE.md", "\\\\?\\UNC\\srv.invalid\\share\\CLAUDE.md");
    link(".omega\\skills", `${SHARE}\\skills`, "dir");
    link(".cursor", `${SHARE}\\cursor`, "dir");
    link("shared", SHARE, "dir");
    link("package.json", "shared\\package.json");
    const started = performance.now();
    expect(farNamesOf(root)).toEqual([
      { name: ".cursor", place: "\\\\srv.invalid\\share\\cursor" },
      { name: ".omega/skills", place: "\\\\srv.invalid\\share\\skills" },
      { name: "AGENTS.md", place: "\\\\srv.invalid\\share\\agents.md" },
      { name: "CLAUDE.md", place: "\\\\srv.invalid\\share\\claude.md" },
      { name: "package.json", place: "\\\\srv.invalid\\share\\package.json" },
    ]);
    // A look at that computer takes seconds.
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("knows its own drive by its other name, and no share, pipe or Linux that is not there", () => {
    writeFileSync(path.join(root, "notes.md"), "x\n");
    const own = `\\\\localhost\\${root[0]}$\\${root.slice(3)}`;
    link("AGENTS.md", `${own}\\notes.md`);
    link("package.json", `${own}\\claude.md`);
    link("CLAUDE.md", `${SHARE}\\x`); // behind the one before
    link(".cursorrules", "\\\\localhost\\pipe\\x");
    link("GEMINI.md", "\\\\wsl$\\No-Such-Linux\\x");
    link("AGENTS.local.md", `\\\\localho\u017Ft\\${root[0]}$\\x`); // a long s is no s for Windows
    expect(farNamesOf(root).map(({ name }) => name)).toEqual([
      ".cursorrules",
      "AGENTS.local.md",
      "CLAUDE.md",
      "GEMINI.md",
      "package.json",
    ]);
  });

  it("names none in a folder whose links stay here, or that are not read at the start", () => {
    writeFileSync(path.join(root, "notes.md"), "x\n");
    link("AGENTS.md", "notes.md");
    link("data", SHARE, "dir");
    link(".env", `${SHARE}\\env`);
    link(".github\\workflows\\a.yml", `${SHARE}\\a.yml`);
    expect(farNamesOf(root)).toEqual([]);
  });
});
