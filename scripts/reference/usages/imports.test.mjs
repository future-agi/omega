import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { rankUndocumented, scanImports } from "./imports.mjs";

test("imports are joined to symbols by import path and name, and ranked by file count", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "usages-"));
  mkdirSync(path.join(root, "examples"));
  writeFileSync(path.join(root, "examples", "a.ts"), 'import { foo, type Bar as B } from "@x/pkg";\nimport { foo } from "./local.js";\n');
  writeFileSync(path.join(root, "examples", "b.ts"), 'import { foo, other } from "@x/pkg/sub";\n');
  const uses = scanImports(root);
  const shards = [{ symbols: [
    { id: "typescript:x-pkg/index/foo", name: "foo", kind: "function", importPaths: ["@x/pkg", "@x/pkg/sub"] },
    { id: "typescript:x-pkg/index/Bar", name: "Bar", kind: "interface", importPaths: ["@x/pkg"] },
    { id: "typescript:x-pkg/index/done", name: "done", kind: "function", importPaths: ["@x/pkg"] },
  ] }];
  const ranked = rankUndocumented(shards, uses, (s) => s.name === "done");
  assert.deepEqual(ranked.map((r) => [r.name, r.files]), [["foo", 2], ["Bar", 1]]);
});
