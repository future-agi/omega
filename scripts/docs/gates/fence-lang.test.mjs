import assert from "node:assert/strict";
import test from "node:test";
import { assertClean, check, fence, found, tree } from "./_fixture.mjs";

const PAGE = "docs/public-docs/how-to/retry.md";
const add = (lines) => (page) => `${page}\n${lines.join("\n")}\n`;

test("fence-lang: the Python deployment client guide accepts Python", (t) => {
  const root = tree(t, { "docs/public-docs/deploy/connect-from-python.md": `# Connect\n<!-- page: type=how-to status=ready -->\n${fence("python", ["from omega_client import connect"])}\n` });
  assert.deepEqual(found(check(root, ["--only", "fence-lang"]), "fence-lang"), []);
});

test("fence-lang: the clean fixture passes (a ts include, a verified bash fence, recipe js from the cookbook)", (t) => {
  assertClean(t, "fence-lang");
});

test("fence-lang: python, plain js and an unverified shell fence on a how-to fail (known positive)", (t) => {
  const root = tree(t, {
    "examples/docs/how-to/helper.mjs": "export const x = 1;\n",
    [PAGE]: add([
      "<!-- include: examples/docs/how-to/helper.mjs -->",
      fence("js", ["export const x = 1;"]),
      "",
      fence("python", ["print('hi')"]),
      "",
      fence("bash", ["pnpm build"])
    ])
  });
  assert.deepEqual(found(check(root, ["--only", "fence-lang"]), "fence-lang"), [
    [PAGE, "js-not-ts", "examples/docs/how-to/helper.mjs"],
    [PAGE, "python-fence", "python"],
    [PAGE, "shell-unverified", "bash: pnpm build"]
  ]);
});

test("fence-lang: Python fences are refused on integration and v1 pages", (t) => {
  const root = tree(t, {
    "docs/public-docs/integrations/python.md": `# Python\n<!-- page: type=integration status=ready evidence=unit -->\n\n${fence("py", ["print(1)"])}\n`,
    "docs/public-docs/guides/old.md": `# Old guide\n\n${fence("bash", ["pnpm build"])}\n\n${fence("js", ["// not included"])}\n\n${fence("py", ["print(2)"])}\n`
  });
  assert.deepEqual(found(check(root, ["--only", "fence-lang"]), "fence-lang"), [["docs/public-docs/guides/old.md", "python-fence", "py"], ["docs/public-docs/integrations/python.md", "python-fence", "py"]]);
});

test("fence-lang: an output-of marker counts as verification, and a get-started v2 page gets the shell rule", (t) => {
  const root = tree(t, {
    "docs/public-docs/get-started/installation.md": `# Installation\n<!-- page: type=meta status=ready -->\n\n<!-- output-of: node --version -->\n${fence("console", ["v22"])}\n\n${fence("sh", ["git clone x"])}\n`
  });
  assert.deepEqual(found(check(root, ["--only", "fence-lang"]), "fence-lang"), [["docs/public-docs/get-started/installation.md", "shell-unverified", "sh: git clone x"]]);
});
