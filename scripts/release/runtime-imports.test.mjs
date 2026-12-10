import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadDistribution } from "./coordinates.mjs";
import { loadTypeScript, rewriteProse, rewriteText } from "./rewrite-specifiers.mjs";
import { checkRuntimeLoads, runtimeLoadSites } from "./runtime-imports.mjs";

const check = (text, options = {}) => checkRuntimeLoads({ "chunk.mjs": text }, { artifact: "cli", reviewed: [], ...options });

test("the shape that ran a stranger's @omega/core is refused: a held name reaching import() through a variable", () => {
  // packages/cli/src/index.ts before the fix, as esbuild left it in omega.mjs.
  const prewarm = 'var PREWARM = ["@omega/core", "@omega/bench"];\nfor (const specifier of PREWARM) {\n  try { await import(specifier); } catch {}\n}\n';
  const { problems } = check(prewarm);
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /chunk\.mjs:3 .*import\(specifier\) loads a computed name/);
});

test("every way to load or resolve a literal held name is refused", () => {
  const source = [
    'await import("@omega/core");',
    "require('@omega/bench/x');",
    '__require("@omega/memory");',
    'createRequire(import.meta.url)("@omega/sdk");',
    'require.resolve("@omega/cli");',
    'createRequire(here).resolve("@omega/hub");',
    'import.meta.resolve("@omega/server");',
    "await import(`@omega/${name}`);",
    'require("@omega/" + name);'
  ].join("\n");
  const { problems } = check(source);
  assert.equal(problems.length, 9, problems.join("\n"));
  assert.ok(problems.slice(0, 7).every((line) => /loads a third-party-held name/.test(line)), problems.join("\n"));
  assert.ok(problems.slice(7).every((line) => /builds a third-party-held name/.test(line)), problems.join("\n"));
});

test("a const-bound literal is folded, and what is not a load call is ignored", () => {
  const source = [
    'async function open() { const moduleName = "node:sqlite"; return await import(moduleName); }',
    'const lazy = await import("./chunks/tui-ABC.mjs");',
    'require("node:fs");',
    "class Loop { import(state) { return state; } require(id) { return id; } }",
    "kernel.require(id); this.import(state);",
    '// await import(specifier) in a comment, and require(name)',
    'const doc = "call import(x) or require(name) yourself";',
    "await import(/* @vite-ignore */ './x.mjs');"
  ].join("\n");
  const { problems, sites } = check(source);
  assert.deepEqual(problems, []);
  assert.deepEqual(sites.map((site) => site.literal), ["node:sqlite", "./chunks/tui-ABC.mjs", "node:fs", "./x.mjs"]);
});

test("a reviewed computed load passes only at its reviewed count, in the module esbuild says it came from", () => {
  const reviewed = [{ artifact: "cli", module: "packages/studio/dist/project/entry-loader.js", call: "import", argument: "url", count: 1, reason: "test" }];
  const once = "// packages/core/dist/other.js\nconst a = 1;\n// packages/studio/dist/project/entry-loader.js\nvar nativeImport = (url) => import(url);\n";
  assert.deepEqual(check(once, { reviewed }).problems, []);
  const twice = `${once}var again = (url) => import(url);\n`;
  assert.match(check(twice, { reviewed }).problems.join("\n"), /matched 2 time\(s\), not 1/);
  const elsewhere = "// packages/core/dist/other.js\nvar nativeImport = (url) => import(url);\n";
  const moved = check(elsewhere, { reviewed }).problems.join("\n");
  assert.match(moved, /packages\/core\/dist\/other\.js\): import\(url\) loads a computed name/);
  assert.match(moved, /matched 0 time\(s\), not 1/);
  assert.match(check(once, { reviewed, artifact: "@omega/core" }).problems.join("\n"), /loads a computed name/, "an entry excuses only its own artifact");
});

test("bundled library entries still match their reviewed source module independently of the physical chunk", () => {
  const source = "async function open(spec) { return import(spec.packageName); }\n";
  const artifact = "@omega/memory";
  assert.deepEqual(checkRuntimeLoads({ "dist/memory-optional-dependency.js": source }, { artifact }).problems, []);
  const bundle = `// packages/memory/dist/memory-optional-dependency.js\n${source}`;
  assert.deepEqual(checkRuntimeLoads({ "dist/chunk.js": bundle }, { artifact }).problems, []);
});

test("sites carry the line and source module", () => {
  const [site] = runtimeLoadSites("// packages/cli/dist/model-command.js\n\nconst loaded = await import(moduleUrl);\n", "chunk.mjs");
  assert.deepEqual(site, { call: "import", argument: "moduleUrl", module: "packages/cli/dist/model-command.js", line: 3 });
});

test("the shipped Docker provisioner loads its hardening entry point through a literal relative import", async () => {
  const file = "provisioners/docker-machine.mjs";
  const source = await readFile(new URL(`../../packages/core/${file}`, import.meta.url), "utf8");
  // One file of @omega/core, so no reviewed core entry applies here (each reviewed site must match in the full package scan).
  const { problems, sites } = checkRuntimeLoads({ [file]: source }, { artifact: "@omega/core", reviewed: [] });
  assert.deepEqual(problems, []);
  assert.deepEqual(sites.filter((site) => site.call === "import").map((site) => site.literal), ["../dist/harden-entry-point.js"]);
  const unrelated = checkRuntimeLoads({ [file]: `${source}\nawait import(otherModule);\n` }, { artifact: "@omega/core", reviewed: [] });
  assert.equal(unrelated.problems.length, 1, unrelated.problems.join("\n"));
  assert.match(unrelated.problems[0], /import\(otherModule\) loads a computed name/);
});

for (const adapter of ["code-worker-adapter", "model-provider-adapter", "realtime-adapter", "robotics-adapter", "workflow-runtime-adapter"]) {
  test(`${adapter}: only the reviewed user-module import passes in the emitted CLI`, async () => {
    const source = await readFile(new URL(`../../packages/${adapter}/src/cli.ts`, import.meta.url), "utf8");
    const ts = loadTypeScript();
    // Exercise the real loader after TypeScript emission, at the package-relative path staging scans.
    // Do not execute the CLI or any user module: this is a deterministic release-gate test.
    const { outputText, diagnostics } = ts.transpileModule(source, {
      fileName: "cli.ts",
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      reportDiagnostics: true
    });
    assert.deepEqual(diagnostics, []);
    const artifact = `@omega/${adapter}`;
    const checkCli = (text) => checkRuntimeLoads({ "dist/cli.js": text }, { artifact });
    const { problems, sites } = checkCli(outputText);
    assert.deepEqual(problems, []);
    assert.deepEqual(sites.filter((site) => site.literal === undefined).map(({ call, argument, module }) => ({ call, argument, module })), [
      { call: "import", argument: "moduleUrl", module: "dist/cli.js" }
    ]);

    // The existing gate must still reject a different call even beside the allowed import.
    const unrelated = checkCli(`${outputText}\nawait import(otherModule);\n`).problems;
    assert.equal(unrelated.length, 1, unrelated.join("\n"));
    assert.match(unrelated[0], /import\(otherModule\) loads a computed name/);
    assert.match(checkCli(`${outputText}\nawait import(moduleUrl);\n`).problems.join("\n"), /matched 2 time\(s\), not 1/);
    assert.match(checkCli("").problems.join("\n"), /matched 0 time\(s\), not 1/);

    const moved = checkRuntimeLoads({ "dist/other.js": outputText }, { artifact }).problems.join("\n");
    assert.match(moved, /dist\/other\.js:.*import\(moduleUrl\) loads a computed name/);
    assert.match(moved, /matched 0 time\(s\), not 1/);
    const otherArtifact = checkRuntimeLoads({ "dist/cli.js": outputText }, { artifact: "@omega/unreviewed-adapter" });
    assert.match(otherArtifact.problems.join("\n"), /import\(moduleUrl\) loads a computed name/);
    const otherFile = checkRuntimeLoads({ "dist/cli.js": outputText, "dist/other.js": "await import(moduleUrl);" }, { artifact });
    assert.match(otherFile.problems.join("\n"), /dist\/other\.js:.*import\(moduleUrl\) loads a computed name/);
    assert.match(checkCli(`${outputText}\nrequire(moduleUrl);\n`).problems.join("\n"), /require\(moduleUrl\) loads a computed name/);
    assert.match(checkCli(`${outputText}\nawait import("@omega/core");\n`).problems.join("\n"), /loads a third-party-held name/);

    // Staging rewrites package names and prose; the reviewed emitted call site must survive both.
    const dist = loadDistribution();
    const staged = rewriteProse(dist, rewriteText(dist, outputText).text, "dist/cli.js").text;
    assert.deepEqual(checkCli(staged).problems, []);

    // A count-preserving move to another physical file must not consume this file's exception,
    // even when the new path ends with exactly the same module suffix.
    const relocated = checkRuntimeLoads({ "dist/cli.js": "export {};", "dist/relocated/dist/cli.js": outputText }, { artifact }).problems;
    assert.equal(relocated.length, 2, relocated.join("\n"));
    assert.match(relocated.join("\n"), /dist\/relocated\/dist\/cli\.js:.*import\(moduleUrl\) loads a computed name/);
    assert.match(relocated.join("\n"), /matched 0 time\(s\), not 1/);
    const additionalFile = checkRuntimeLoads({ "dist/cli.js": outputText, "dist/relocated/dist/cli.js": outputText }, { artifact }).problems;
    assert.equal(additionalFile.length, 1, additionalFile.join("\n"));
    assert.match(additionalFile[0], /dist\/relocated\/dist\/cli\.js:.*import\(moduleUrl\) loads a computed name/);

    // Keep the physical file and line unchanged while changing only the banner's module identity.
    // Neither another package nor even this package's bundle banner is the reviewed unbundled file.
    for (const banner of ["packages/unreviewed-adapter/dist/cli.js", `packages/${adapter}/dist/cli.js`]) {
      const attributed = outputText.replace(/^import .+$/m, `// ${banner}`);
      assert.notEqual(attributed, outputText, "the banner control must replace an existing line");
      assert.equal(runtimeLoadSites(attributed, "dist/cli.js").find((site) => site.argument === "moduleUrl").line,
        sites.find((site) => site.argument === "moduleUrl").line, "the banner control must keep the reviewed line");
      const wrongModule = checkCli(attributed).problems.join("\n");
      assert.match(wrongModule, /import\(moduleUrl\) loads a computed name/);
      assert.match(wrongModule, /matched 0 time\(s\), not 1/);
    }

    // Count 1 in the right file is not enough: removing the reviewed call and adding it elsewhere
    // in that same file still fails. A blank line moving the original call also requires review.
    const withoutReviewed = outputText.replace("import(moduleUrl)", "Promise.resolve({})");
    assert.notEqual(withoutReviewed, outputText);
    const movedInFile = checkCli(`${withoutReviewed}\nasync function other(moduleUrl) { return import(moduleUrl); }\n`).problems;
    assert.equal(movedInFile.length, 1, movedInFile.join("\n"));
    assert.match(movedInFile[0], /import\(moduleUrl\) loads a computed name/);
    assert.match(movedInFile[0], /The reviewed call site is dist\/cli\.js:\d+/);
    const movedLine = outputText.replace("const loaded = await import(moduleUrl)", "\nconst loaded = await import(moduleUrl)");
    assert.notEqual(movedLine, outputText);
    assert.match(checkCli(movedLine).problems.join("\n"), /import\(moduleUrl\) loads a computed name/);

    // A second call in the same file is independently unreviewed, not just an aggregate overage.
    const secondCall = checkCli(`${outputText}\nawait import(moduleUrl);\n`).problems.join("\n");
    assert.match(secondCall, /import\(moduleUrl\) loads a computed name/);
    assert.match(secondCall, /matched 2 time\(s\), not 1/);
    // Two same-shaped calls on the reviewed line cannot share its exception either.
    const sameLine = outputText.replace("import(moduleUrl)", "(import(moduleUrl), import(moduleUrl))");
    assert.match(checkCli(sameLine).problems.join("\n"), /matched 2 time\(s\), not 1/);
  });
}
