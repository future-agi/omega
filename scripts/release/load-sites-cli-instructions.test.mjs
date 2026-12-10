// The built CLI's chat/project-instructions.js passes the bundle load-site check with no reviewed row: the trust
// preview names no node-executable site (process.execPath or process.argv0), so `pnpm pack:cli` can vouch for it.
// Run after `pnpm -r --sort build`.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkLoadSites, RESOLVER_MODULE } from "./load-sites.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const BUILT = "packages/cli/dist/chat/project-instructions.js";

test("the built trust preview module has no load site the bundle check refuses", (t) => {
  if (!existsSync(path.join(REPO, BUILT))) { t.skip(`${BUILT} is not built: run pnpm -r --sort build first`); return; }
  const text = readFileSync(path.join(REPO, BUILT), "utf8");
  const files = { "chunks/r.mjs": `// ${RESOLVER_MODULE}\nfunction importUserModule(u) { return import(u); }\n`, [BUILT]: text, "omega.mjs": "export {};\n" };
  const { problems } = checkLoadSites(files, { shipped: Object.keys(files) });
  // Only this module is checked, so its relative imports read as not shipped here; the bundle check ships them all.
  // The site this test guards is the node-executable kind (process.execPath, process.argv0).
  const nodeExecutable = problems.filter((problem) => /process\.execPath|process\.argv0|node-executable/.test(String(problem)));
  assert.deepEqual(nodeExecutable, []);
});
