import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { REPO_ROOT, loadDistribution, npmScope, shortName } from "./coordinates.mjs";
import { lintStagedText } from "./held-text-lint.mjs";
import { rewriteText } from "./rewrite-specifiers.mjs";
import { exportsSubpath, packageOf, readStaged, stagedImportProblems } from "./staged-imports.mjs";
import { stageLibrary, stagedRuntimeLoads } from "./stage-npm.mjs";

const dist = loadDistribution();
const core = (files, more = {}) => ({
  manifest: {
    name: "@future-agi/omega-core",
    dependencies: { "@future-agi/omega-memory": "1.0.0", zod: "4" },
    ...more,
  },
  files,
});
const memory = {
  manifest: {
    name: "@future-agi/omega-memory",
    exports: {
      ".": "./dist/index.js",
      "./stores": "./dist/stores.js",
      "./kinds/*": "./dist/kinds/*.js",
      "./kinds/private": null,
    },
  },
  files: {},
};

test("a specifier is split into the package npm looks for and the subpath in it", () => {
  assert.deepEqual(packageOf("@future-agi/omega-memory/stores/x"), [
    "@future-agi/omega-memory",
    "./stores/x",
  ]);
  assert.deepEqual(packageOf("zod"), ["zod", "."]);
  for (const own of [
    "./a.js",
    "../b.js",
    "/c.js",
    "#d",
    "node:fs",
    "fs",
    "fs/promises",
    "file:///e.js",
    "https://example.com/f.js",
  ])
    assert.equal(packageOf(own), undefined, own);
});

test("a subpath counts only where the other package exports it", () => {
  const { exports } = memory.manifest;
  for (const subpath of [".", "./stores", "./kinds/a"])
    assert.equal(exportsSubpath(exports, subpath), true, subpath);
  for (const subpath of ["./json", "./kinds/", "./kinds/private", "./dist/index.js"])
    assert.equal(exportsSubpath(exports, subpath), false, subpath);
  assert.equal(exportsSubpath({ import: "./index.js" }, "."), true);
  assert.equal(exportsSubpath("./index.js", "./x"), false);
  assert.equal(exportsSubpath(undefined, "./x"), true);
});

test("names an npm install brings are no problem", () => {
  const files = {
    "dist/a.js":
      'import { z } from "zod";\nimport fs from "node:fs";\nimport "@future-agi/omega-memory/stores";\nexport * from "./b.js";\nconst self = await import("@future-agi/omega-core");\n// import "@omega/memory";\n',
    "dist/a.d.ts":
      'import type { Pool } from "a-package-its-reader-adds";\nexport type S = import("@future-agi/omega-memory/kinds/x").S;\n',
  };
  assert.deepEqual(stagedImportProblems([core(files), memory]), []);
});

test("a workspace name, an undeclared package and a subpath nobody exports are each named with their file", () => {
  const files = {
    "dist/a.js":
      'import "@omega/memory/json";\nimport "@future-agi/omega-memory/json";\nimport "left-out";\n',
    "dist/b.d.ts": 'export type S = import("@omega/memory").S;\n',
  };
  assert.deepEqual(stagedImportProblems([core(files), memory]), [
    '@future-agi/omega-core: dist/a.js imports "@omega/memory/json", a name of the workspace that npm does not have from us',
    '@future-agi/omega-core: dist/a.js imports "@future-agi/omega-memory/json", which @future-agi/omega-memory does not export',
    '@future-agi/omega-core: dist/a.js imports "left-out", which its package.json does not name',
    '@future-agi/omega-core: dist/b.d.ts imports "@omega/memory", a name of the workspace that npm does not have from us',
  ]);
  const undeclared = stagedImportProblems([
    core({ "dist/c.d.ts": 'import "@future-agi/omega-memory";\n' }, { dependencies: {} }),
    memory,
  ]);
  assert.equal(undeclared.length, 1, "an Omega package is checked in a declaration file too");
});

test("an import at the end of a file is mapped and checked, also behind a quote or a backquote in a regular expression", () => {
  const before = [
    "const quoted = (value) => `'${String(value).replace(/'/g, \"''\")}'`;",
    "const fenced = (rest) => /^```[^\\n]*/.test(rest);",
  ];
  for (const lines of [...before.map((line) => [line]), before]) {
    const { text } = rewriteText(
      dist,
      [...lines, 'import { last } from "@omega/memory/json-fault";', ""].join("\n"),
      "x.js",
    );
    assert.match(text, /from "@future-agi\/omega-memory\/json-fault";\n$/u, lines.join("\n"));
    assert.equal(
      stagedImportProblems([core({ "dist/x.js": text }), memory]).length,
      1,
      "and the check reads it",
    );
  }
});

const unbuilt = dist.ship.libraries.filter((name) => {
  const dir = path.join(REPO_ROOT, "packages", shortName(name));
  const { files = ["dist"] } = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  return files.includes("dist") && !existsSync(path.join(dir, "dist"));
});

// The built workspace, staged and checked as stageAll does it for the libraries: a release that would be refused is red
// here. Where a library is not built, build-release.mjs still makes the same checks.
test("every shipped library stages: its texts, its run-time loads and every module it names", {
  skip: unbuilt.length > 0 && `not built: ${unbuilt.join(", ")}`,
}, async () => {
  const out = mkdtempSync(path.join(tmpdir(), "omega-staged-imports-"));
  try {
    const packages = [];
    const problems = [];
    for (const workspaceName of dist.ship.libraries) {
      const staged = await stageLibrary(dist, {
        repoRoot: REPO_ROOT,
        workspaceName,
        version: "1.0.0",
        outDir: out,
        publicRegistry: true,
      });
      packages.push(await readStaged(staged.stageDir));
      problems.push(
        ...(await lintStagedText(staged.stageDir, {
          workspace: workspaceName,
          scope: npmScope(dist),
          distribution: dist,
        })),
      );
      problems.push(
        ...(await stagedRuntimeLoads(staged.stageDir, { artifact: workspaceName })).problems,
      );
    }
    assert.ok(
      packages.reduce((files, each) => files + Object.keys(each.files).length, 0) > 1000,
      "the built files were read",
    );
    assert.deepEqual([...problems, ...stagedImportProblems(packages)], []);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
