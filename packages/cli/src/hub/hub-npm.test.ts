// How a copied entry starts with plain Node: Omega's packages by their published names, never by the short ones alone.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PUBLISHED_PREFIX, entryPackages, publishedName, startLines } from "./hub-npm.js";
import { registryRunRefusal } from "./hub-runner.js";
import { REPO_ROOT } from "./hub-test-support.js";

const folders: string[] = [];
afterEach(() =>
  folders.splice(0).forEach((folder) => rmSync(folder, { recursive: true, force: true })),
);

function project(files: Record<string, unknown>): string {
  const folder = mkdtempSync(path.join(tmpdir(), "hub-npm-"));
  folders.push(folder);
  for (const [rel, value] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(folder, rel)), { recursive: true });
    writeFileSync(path.join(folder, rel), JSON.stringify(value));
  }
  return folder;
}
const CORE = "node_modules/@omega/core/package.json";
const ALIAS = { "@omega/core": "npm:@future-agi/omega-core@^1" };

describe("the published names", () => {
  it("are the ones of the release configuration", () => {
    const config = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "release", "distribution.json"), "utf8"),
    );
    expect(PUBLISHED_PREFIX).toBe(config.names.npm);
    expect(publishedName("@omega/core")).toBe("@future-agi/omega-core");
    for (const name of config.ship.libraries)
      expect(publishedName(name)).toBe(name.replace("@omega/", `${config.names.npm}-`));
    for (const name of [config.ship.cli, "@omega/managed-client", "@omega/no-such-package"])
      expect(publishedName(name)).toBeUndefined();
  });
});

describe("the packages a project has", () => {
  it.each([
    ["none", {}, { missing: ["@omega/core"], foreign: [] }],
    [
      "Omega's from npm",
      { [CORE]: { name: "@future-agi/omega-core" } },
      { missing: [], foreign: [] },
    ],
    [
      "somebody else's that calls itself private",
      { [CORE]: { name: "@omega/core", private: true } },
      { missing: [], foreign: ["@omega/core"] },
    ],
    [
      "somebody else's",
      { [CORE]: { name: "@omega/core", version: "0.0.1" } },
      { missing: [], foreign: ["@omega/core"] },
    ],
  ])("%s", (_, files, expected) => {
    expect(entryPackages(project(files), ["@omega/core", "@omega/core/testing"])).toEqual(expected);
  });

  it.each([
    ["Omega's address", "@future-agi/omega-core/-/omega-core-1.0.0.tgz", []],
    ["another address", "@omega/core/-/core-0.0.1.tgz", ["@omega/core"]],
  ])("npm wrote down %s, whatever the package calls itself", (_, file, foreign) => {
    const resolved = `https://registry.npmjs.org/${file}`;
    const root = project({
      "node_modules/.package-lock.json": {
        packages: { "node_modules/@omega/core": { resolved } },
      },
      [CORE]: { name: "@future-agi/omega-core" },
    });
    expect(entryPackages(root, ["@omega/core"])).toEqual({ missing: [], foreign });
  });

  const PNPM = "node_modules/.pnpm/core@1/node_modules";
  it.each([
    ["a linked checkout", "packages/core", []],
    ["pnpm's link to Omega's", `${PNPM}/@future-agi/omega-core`, []],
    ["pnpm's link to somebody else's", `${PNPM}/@omega/core`, ["@omega/core"]],
  ])("%s", (_, folder, foreign) => {
    const root = project({
      [`${folder}/package.json`]: { name: "@future-agi/omega-core", private: true },
      "app/package.json": {},
    });
    mkdirSync(path.join(root, "app/node_modules/@omega"), { recursive: true });
    symlinkSync(path.join(root, folder), path.join(root, "app/node_modules/@omega/core"));
    expect(entryPackages(path.join(root, "app"), ["@omega/core"])).toEqual({
      missing: [],
      foreign,
    });
  });
});

describe("the lines that start an entry", () => {
  it("name both names when package.json does not", () => {
    const install =
      'npm install "@omega/core@npm:@future-agi/omega-core@^1" "@omega/gateway@npm:@future-agi/omega-gateway@^1"';
    expect(startLines(project({}), ["@omega/core", "@omega/gateway"], "main.mjs")).toEqual([
      install,
      "node main.mjs",
    ]);
    expect(
      startLines(
        project({ "package.json": { dependencies: { "@omega/core": "^1" } } }),
        ["@omega/core"],
        "main.mjs",
      )?.[0],
    ).toContain("npm:@future-agi/omega-core");
  });

  it("need no name when package.json has the published one, and no install without an import", () => {
    expect(
      startLines(project({ "package.json": { dependencies: ALIAS } }), ["@omega/core"], "main.ts"),
    ).toEqual(["npm install", "node main.ts"]);
    expect(startLines(project({}), [], "main.ts")).toEqual(["node main.ts"]);
  });

  it("are not given for a package that npm does not have, or without a file", () => {
    expect(startLines(project({}), ["@omega/cli"], "main.mjs")).toBeUndefined();
    for (const file of [null, "main $(id).mjs", "a;b.mjs", "-e.mjs"])
      expect(startLines(project({}), ["@omega/core"], file)).toBeUndefined();
  });
});

it("a registry entry that cannot run here names the command that helps", () => {
  const said = registryRunRefusal("hub:harbor-tools/tide-times");
  expect(said).toContain("omega hub add hub:harbor-tools/tide-times prints the lines.");
  expect(said.trimEnd()).not.toContain("\n");
});
