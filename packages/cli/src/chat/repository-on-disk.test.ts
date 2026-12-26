/** What is asked before @omega/core is loaded, and what after. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const git = vi.hoisted(() => ({ canLeadAway: true }));
vi.mock("../own-programs.js", () => ({ canLeadGitAway: () => git.canLeadAway }));
const { repositoryOnDisk, tellRepositoryOnDisk } = await import("./repository-on-disk.js");

let top = "";
beforeEach(() => {
  top = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega-on-disk-")));
  mkdirSync(path.join(top, "shop", ".git"), { recursive: true });
  mkdirSync(path.join(top, "shop", "src"));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(top, { recursive: true, force: true });
});

it("leaves it to git on other systems", () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  expect(repositoryOnDisk(path.join(top, "shop", "src"))).toBeUndefined();
});

it("takes the folder with a `.git` on Windows, and what it is told once that is known", () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  expect(repositoryOnDisk(path.join(top, "shop", "src"))).toEqual({ top: path.join(top, "shop") });
  expect(repositoryOnDisk(top)).toEqual({});
  tellRepositoryOnDisk((folder) => (folder === top ? { branch: "main" } : undefined));
  expect(repositoryOnDisk(top)).toEqual({ branch: "main" });
  expect(repositoryOnDisk(path.join(top, "shop"))).toEqual({ top: path.join(top, "shop") });
  git.canLeadAway = false;
  expect(repositoryOnDisk(path.join(top, "shop"))).toBeUndefined();
});
