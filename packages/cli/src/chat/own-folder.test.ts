import path from "node:path";
import type { JsonObject } from "@omega/core";
import { describe, expect, it } from "vitest";
import { refusesOwnFolder } from "./own-folder-refusal.js";
import { withoutOwnFolders } from "./own-folder.js";
import { screenCause } from "./tui/plain-screen.js";
import { formatTuiToolNotRun } from "./tui/turn-error-copy.js";

const ROOT = path.resolve("/work/letters");
const listing = (names: readonly string[]): JsonObject => ({
  path: ".",
  entries: [...names],
  details: names.map((name) => ({ name, kind: "directory" })),
});

describe("Omega's own folder in a listing for a person", () => {
  it("is left out where it stands, and only there", () => {
    const env = { OMEGA_HOME: path.join(ROOT, "omega-home") };
    const names = [".git", ".omega", "app", "omega-home", "omega-homework"];
    const kept = [".git", "app", "omega-homework"];
    expect(withoutOwnFolders(listing(names), undefined, ROOT, env)).toEqual(listing(kept));
    // The names of another folder are another matter.
    const deeper = listing([".omega", "omega-home"]);
    expect(withoutOwnFolders(deeper, "app", ROOT, env)).toBe(deeper);
  });

  it("leaves every other result as it is", () => {
    for (const other of [listing(["a", "b"]), { path: "x", error: "no such folder" }, "text", null])
      expect(withoutOwnFolders(other, ".", ROOT, {})).toBe(other);
  });
});

describe("a command that names Omega's own folder", () => {
  const refusal = (named: string): string =>
    `Sandbox anti-leak policy forbids command referencing protected path: ${named} — the sandbox policy refused this before any approval prompt; the operator was not asked and did not decline it.`;

  it("is told apart from one that names another protected path", () => {
    expect(refusesOwnFolder(refusal(".omega"), {})).toBe(true);
    expect(refusesOwnFolder(refusal("../../home/ada/.omega"), {})).toBe(true);
    expect(
      refusesOwnFolder(refusal("omega-home"), { OMEGA_HOME: "/work/letters/omega-home" }),
    ).toBe(true);
    expect(refusesOwnFolder(refusal("omega-home"), {})).toBe(false);
    expect(refusesOwnFolder(refusal("../.ssh/id_rsa"), {})).toBe(false);
    expect(refusesOwnFolder("command failed: cat .omega", {})).toBe(false);
  });

  it("is one plain sentence for the person", () => {
    expect(screenCause(refusal(".omega"))).toBe("it names Omega's own folder, so it did not run");
    expect(screenCause(refusal(".ssh"))).toBe("Protected path: .ssh");
    expect(formatTuiToolNotRun("shell", refusal(".omega"))?.split("\n")[0]).toMatch(
      /^Tool shell did not run: it names Omega's own folder, which is protected\. \[TUI-TOOL-\d+\]$/u,
    );
  });
});
