import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { trustCeremonyNeededAfterArgv } from "./directory-trust-argv.js";
import {
  HOME_IN_GIT_NOT_KEPT,
  HOME_NOT_KEPT,
  nextStartHere,
  NO_PROJECT_NOT_KEPT,
  placeWithoutProject,
  startAnswerIsKept,
  yesForGood,
} from "./trust-answer-kept.js";

const base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-kept-")));
const home = path.join(base, "people", "ada");
const project = path.join(home, "work", "app");
mkdirSync(project, { recursive: true });
for (const name of ["Desktop", "Downloads"]) mkdirSync(path.join(home, name, "app"), { recursive: true });
symlinkSync(home, path.join(base, "to-home"));
const env = { HOME: home, OMEGA_HOME: path.join(base, "omega-home") };

describe("a folder that is no project", () => {
  it.each([
    ["the home folder", home, "home"],
    ["the home folder by a link", path.join(base, "to-home"), "home"],
    ["the folder of all home folders", path.join(base, "people"), "other"],
    ["the top of the disk", path.parse(home).root, "other"],
    ["the desktop", path.join(home, "Desktop"), "other"],
    ["the downloads folder", path.join(home, "Downloads"), "other"],
    ["the downloads folder by a link", path.join(base, "to-home", "Downloads"), "other"],
    ["the folder for temporary files", tmpdir(), "other"],
    ["a folder on the desktop", path.join(home, "Desktop", "app"), undefined],
    ["a folder in the downloads folder", path.join(home, "Downloads", "app"), undefined],
    ["a folder among the temporary files", `${base}-next`, undefined],
    ["a project", project, undefined],
    ["a folder of the home folder", path.join(home, "work"), undefined],
    ["a folder whose name begins like the home folder", `${home}-old`, undefined],
  ] as const)("%s", (_what, folder, place) => {
    expect(placeWithoutProject(folder, env)).toBe(place);
    expect(nextStartHere(folder, env)).toBe(place === undefined ? "asks again" : "does not trust it");
    // Nobody is asked there at a start, and everywhere else as before.
    expect(trustCeremonyNeededAfterArgv({}, { workspaceRoot: folder, env })).toBe(place === undefined);
  });

  it.runIf(process.platform === "win32")("the system's own folder on Windows", () => {
    const windows = process.env.SystemRoot!;
    expect(placeWithoutProject(path.join(windows, "System32"), { ...env, SystemRoot: windows })).toBe("other");
  });
});

describe("a yes that was saved for good in a folder that is no project", () => {
  it.each([
    ["the home folder", home, "You have trusted your home folder for good. [d] takes that back."],
    ["the downloads folder", path.join(home, "Downloads"), "You have trusted this folder for good. [d] takes that back."],
    ["a project", project, undefined],
  ])("%s", (_what, folder, says) => {
    const its = { ...env, OMEGA_HOME: mkdtempSync(path.join(base, "omega-")) };
    expect(yesForGood(folder, its, "[d]")).toBeUndefined();
    recordDirectoryTrustDecision({ workspaceRoot: folder, decision: "trusted", sessionId: "s", env: its });
    expect(yesForGood(folder, its, "[d]")).toBe(says);
    recordDirectoryTrustDecision({ workspaceRoot: folder, decision: "reduced", sessionId: "s", env: its });
    expect(yesForGood(folder, its, "[d]")).toBeUndefined();
    expect(trustCeremonyNeededAfterArgv({}, { workspaceRoot: folder, env: its })).toBe(false); // the next start asks nobody
  });
});

describe("whether one key at the start's folder question trusts for good", () => {
  it.each([
    ["a project", project, true],
    ["a folder above the home folder", path.join(base, "people"), false],
    ["the home folder", home, false],
    ["the home folder by a link", path.join(base, "to-home"), false],
    ["the whole disk", path.parse(home).root, false],
    ["the desktop", path.join(home, "Desktop"), false],
    ["a folder in the downloads folder", path.join(home, "Downloads", "app"), true],
    ["a folder whose name begins like the home folder", `${home}-old`, true],
  ])("%s", (_what, folder, kept) => {
    const why = placeWithoutProject(folder, env) === "home" ? HOME_NOT_KEPT : NO_PROJECT_NOT_KEPT;
    expect(startAnswerIsKept(folder, env)).toEqual(kept ? { kept } : { kept, why, never: true });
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
