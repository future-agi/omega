// The bundle's TUI-externals check reads esbuild's metafile (packages/cli/scripts/bundle.mjs), which records only
// static and literal dynamic imports. A run-time createRequire(...)("react") or a computed import(name) is not in the
// metafile, so the load-site check is what refuses them. These cases pin that it does (fi-security ACK of 84f01e82).
import assert from "node:assert/strict";
import test from "node:test";
import { checkLoadSites, RESOLVER_MODULE } from "./load-sites.mjs";

const RESOLVER = `// ${RESOLVER_MODULE}\nfunction importUserModule(u) { return import(u); }\n`;

function problemsOf(chunk) {
  const files = { "chunks/r.mjs": RESOLVER, "chunks/a.mjs": `// packages/cli/dist/x.js\n${chunk}\n`, "omega.mjs": "export {};\n" };
  return checkLoadSites(files, { shipped: Object.keys(files) }).problems;
}

test("a run-time createRequire(import.meta.url)(\"react\") outside the resolver is refused", () => {
  for (const chunk of [
    'import { createRequire } from "node:module";\nconst require2 = createRequire(import.meta.url);\nrequire2("react");',
    'import { createRequire } from "node:module";\ncreateRequire(import.meta.url)("react");',
    'import { createRequire } from "node:module";\ncreateRequire(import.meta.url)("react/jsx-runtime");'
  ]) {
    const problems = problemsOf(chunk);
    assert.equal(problems.length, 1, chunk);
    assert.match(problems[0], /resolves a package from wherever omega is installed/, chunk);
  }
});

test("an import(name) outside the resolver is refused: a name the check can fold to a package, and a computed one", () => {
  // A constant the check folds is refused as the package it names.
  const folded = problemsOf('const name = "react";\nawait import(name);');
  assert.equal(folded.length, 1);
  assert.match(folded[0], /import\("react"\) resolves a package from wherever omega is installed/);
  // A name only known at run time is refused as a computed load.
  for (const chunk of [
    "export async function load(name) { return import(name); }",
    "const pkgs = process.argv.slice(2);\nfor (const name of pkgs) await import(name);"
  ]) {
    const problems = problemsOf(chunk);
    assert.equal(problems.length, 1, chunk);
    assert.match(problems[0], /outside packages\/studio\/dist\/module-scope\.js/, chunk);
  }
});
