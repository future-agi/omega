import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HOME_IN_GIT_NOT_KEPT, HOME_NOT_KEPT, startAnswerIsKept } from "./trust-answer-kept.js";

const base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-kept-")));
const home = path.join(base, "people", "ada");
const project = path.join(home, "work", "app");
mkdirSync(project, { recursive: true });
symlinkSync(home, path.join(base, "to-home"));
const env = { HOME: home, OMEGA_HOME: path.join(base, "omega-home") };

describe("whether one key at the start's folder question trusts for good", () => {
  it.each([
    ["a project", project, true],
    ["a folder above the home folder", path.join(base, "people"), false],
    ["the home folder", home, false],
    ["the home folder by a link", path.join(base, "to-home"), false],
    ["the whole disk", path.parse(home).root, false],
    ["a folder whose name begins like the home folder", `${home}-old`, true],
  ])("%s", (_what, folder, kept) => {
    expect(startAnswerIsKept(folder, env)).toEqual(kept ? { kept } : { kept, why: HOME_NOT_KEPT });
  });

  it("looks at the folder that gets trusted: a project in a home folder that is one git project", () => {
    expect(startAnswerIsKept(project, env, home)).toEqual({
      kept: false,
      why: HOME_IN_GIT_NOT_KEPT,
    });
    expect(startAnswerIsKept(project, env, path.join(base, "to-home")).kept).toBe(false);
    expect(startAnswerIsKept(project, env, base).kept).toBe(false);
    // The same project with a git folder of its own, or in a git project below the home folder.
    expect(startAnswerIsKept(project, env, project)).toEqual({ kept: true });
    expect(startAnswerIsKept(project, env, path.join(home, "work"))).toEqual({ kept: true });
  });
});
