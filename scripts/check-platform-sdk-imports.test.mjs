import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ALLOWED, findPlatformSdkUse, trackedFiles } from "./check-platform-sdk-imports.mjs";

const SDK = ["@future-agi", "sdk"].join("/");

/** Writes `files` ({ path: text }) into a new directory and scans them. */
function scan(files) {
  const root = mkdtempSync(path.join(tmpdir(), "platform-sdk-imports-"));
  try {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), text);
    }
    return findPlatformSdkUse(root, Object.keys(files)).map((finding) => `${finding.file}: ${finding.what}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("reports every way a script, a Python module or a manifest takes in the platform SDK", () => {
  const found = scan({
    "a.ts": `import { FutureAGIClient } from "${SDK}";\n`,
    "b.mts": `export { x } from "${SDK}/deployments";\n`,
    "c.tsx": `const sdk = await import("${SDK}");\n`,
    "d.cjs": `const sdk = require("${SDK}");\n`,
    "e.py": "import fi\n",
    "f.py": "from fi.deployments import create\n",
    "g.py": "import os, fi.client as client\n",
    "h/package.json": JSON.stringify({ name: "x", peerDependencies: { [SDK]: "^0.2.0" } }),
    "i/pyproject.toml": '[project]\nname = "x"\ndependencies = ["futureagi>=0.7", "futureagi[omega] ; python_version >= \'3.10\'"]\n',
    "requirements-dev.txt": "pytest\nfutureagi==0.7.0\n"
  });
  assert.deepEqual(found, [
    `a.ts: imports ${SDK}`,
    `b.mts: imports ${SDK}/deployments`,
    `c.tsx: imports ${SDK}`,
    `d.cjs: imports ${SDK}`,
    "e.py: imports fi",
    "f.py: imports fi.deployments",
    "g.py: imports fi.client",
    `h/package.json: peerDependencies names ${SDK}`,
    "i/pyproject.toml: requires futureagi>=0.7",
    "i/pyproject.toml: requires futureagi[omega] ; python_version >= '3.10'",
    "requirements-dev.txt: requires futureagi==0.7.0"
  ]);
});

test("finds an import behind a quote or a backquote in a regular expression", () => {
  const found = scan({
    "a.ts": `const quoted = (v: string) => \`'\${v.replace(/'/g, "''")}'\`;\nimport { x } from "${SDK}";\n`,
    "b.mjs": `const fence = /^\`\`\`[^\\n]*/;\nimport { x } from "${SDK}/deployments";\n`
  });
  assert.deepEqual(found, [`a.ts: imports ${SDK}`, `b.mjs: imports ${SDK}/deployments`]);
});

test("does not mistake a name in prose, a string, Omega's own packages or a lookalike module for an import", () => {
  const found = scan({
    "docs/page.md": `Install it with \`npm i ${SDK}\` and \`pip install futureagi\`, then \`from fi import FutureAGIClient\`.\n`,
    "a.ts": `const hint = "npm i ${SDK}";\n// import x from "${SDK}"\nimport { y } from "@future-agi/omega-core";\n`,
    "b.py": "import fire\nfrom fixtures import load\nfrom . import fi\nimport fiona as fi_like\n# import fi\n",
    "c/package.json": JSON.stringify({ name: "@future-agi/omega", dependencies: { "@future-agi/omega-core": "workspace:*", "@future-agi/sdk-extra": "1.0.0" } }),
    "d/pyproject.toml": '[project]\nname = "futureagi-omega"\ndescription = "futureagi tracing for Omega"\ndependencies = ["futureagi-omega>=0.1"]\n'
  });
  assert.deepEqual(found, []);
});

test("Omega has no import of, or dependency on, the platform SDK, and allows none", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  assert.deepEqual(ALLOWED, []);
  assert.deepEqual(findPlatformSdkUse(root, trackedFiles(root)), []);
});
