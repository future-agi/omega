import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { missingFiles, readPackage } from "./shipped-imports.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

test("a file that JavaScript names and the package does not hold is reported, by the file that names it", () => {
  const files = {
    "a.mjs":
      'import { b } from "./b.mjs";\nexport * from "./chunks/c.mjs";\nimport fs from "node:fs";\nimport { z } from "zod";\n',
    "b.mjs": 'export const b = () => import("./late.mjs?v=1");\nrequire("./old.cjs");\n',
    "chunks/c.mjs":
      'export const here = new URL("./run.py", import.meta.url), page = new URL("../app/", import.meta.url), site = new URL("https://example.com/x", import.meta.url), own = new URL(".", import.meta.url);\n',
    "app/index.html": "",
    "chunks/run.py": "",
    "late.mjs": "",
    "old.cjs": "",
  };
  assert.deepEqual(missingFiles(files), []);
  for (const [gone, line] of [
    ["b.mjs", "a.mjs names ./b.mjs"],
    ["chunks/c.mjs", "a.mjs names ./chunks/c.mjs"],
    ["late.mjs", "b.mjs names ./late.mjs?v=1"],
    ["old.cjs", "b.mjs names ./old.cjs"],
    ["chunks/run.py", "chunks/c.mjs names ./run.py"],
    ["app/index.html", "chunks/c.mjs names ../app/"],
  ]) {
    const { [gone]: _gone, ...rest } = files;
    assert.deepEqual(missingFiles(rest), [line]);
  }
});

test("a name in a text or a comment is no file: a starter that Omega writes for a person holds many", () => {
  const starter =
    '// from "./comment.mjs"\nconst starter = `import { x } from "./tools.js";\\nnew URL("./a.py", import.meta.url)`;\nconst quote = /["\'`]/;\nexport { starter, quote };\n';
  assert.deepEqual(
    missingFiles({
      "a.mjs": starter,
      "p/__init__.py": "",
      "p/a.py":
        '"""\nfrom .gone import x\n"""\n# from .gone import x\nTEXT = "from .gone import x"\n',
    }),
    [],
  );
});

test("a module that a Python package imports from itself and does not hold is reported", () => {
  const files = {
    "py/pkg/__init__.py": "VERSION = 1\n",
    "py/pkg/main.py":
      "import json, pkg.tools.shape as shape\nfrom . import VERSION, helper\ntry: from .tools import (\n  first,\n  second as two,\n)\nexcept ImportError: pass\nfrom pkg.tools.shape import Circle\n",
    "py/pkg/helper.py": "from .tools.shape import Circle\nfrom uvicorn import run\n",
    "py/pkg/tools/__init__.py": "from .first import first\n",
    "py/pkg/tools/first.py": "from ..helper import x\nfrom .. import main\n",
    "py/pkg/tools/second.py": "",
    "py/pkg/tools/shape.py": "",
  };
  assert.deepEqual(missingFiles(files), []);
  const without = (gone) => {
    const { [gone]: _gone, ...rest } = files;
    return missingFiles(rest);
  };
  assert.deepEqual(without("py/pkg/helper.py"), [
    "py/pkg/main.py names from . import helper",
    "py/pkg/tools/first.py names from ..helper",
  ]);
  assert.deepEqual(without("py/pkg/tools/second.py"), [
    "py/pkg/main.py names from .tools import second",
  ]);
  assert.deepEqual(without("py/pkg/tools/shape.py"), [
    "py/pkg/main.py names from pkg.tools.shape",
    "py/pkg/main.py names import pkg.tools.shape",
    "py/pkg/helper.py names from .tools.shape",
  ]);
});

// The folders as the bridge's build makes them; the bundle copies them whole. Skipped where the bridge is not built.
const bridge = path.join(ROOT, "packages/studio-adapter-bridge/dist");
test("the bridge's runtime folders are whole, and one file less is noticed", {
  skip: !existsSync(path.join(bridge, "node_runtime")),
}, async () => {
  const node = await readPackage(path.join(bridge, "node_runtime"));
  assert.deepEqual(missingFiles(node), []);
  for (const gone of ["registry.mjs", "project-environment.mjs", "typescript-resolution.mjs"]) {
    const { [gone]: _gone, ...rest } = node;
    assert.ok(
      missingFiles(rest).some((line) => line.endsWith(` names ./${gone}`)),
      gone,
    );
  }
  const python = Object.fromEntries(
    Object.entries(await readPackage(bridge, ["omega_bridge"])).filter(([file]) =>
      /^omega_bridge\/(?:adapters\/)?(?!test_)[a-z_]+\.py$/u.test(file),
    ),
  );
  assert.deepEqual(missingFiles(python), []);
  const { "omega_bridge/registry.py": _registry, ...rest } = python;
  assert.ok(
    missingFiles(rest).some((line) =>
      /^omega_bridge\/bootstrap\.py names from \S*registry/u.test(line),
    ),
  );
});
