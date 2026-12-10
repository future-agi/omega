// The install-and-build page quotes install.sh's prerequisite checks, run for real with a stand-in
// `node`, and Node's own module errors, produced from the checkout and from outside it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { importByPath, main } from "./what-you-see.ts";

test("install.sh stops, exit 1, on an old Node.js and on a missing pnpm", async () => {
  const oldNode = await main("old-node");
  assert.equal(oldNode.status, 1);
  assert.equal(oldNode.text, "$ ./install.sh\nOmega requires Node.js 22.18.0 or later (found 20.18.0). The runtime uses node:sqlite and runs TypeScript with Node's type stripping.");
  const noPnpm = await main("no-pnpm");
  assert.equal(noPnpm.status, 1);
  assert.equal(noPnpm.text, "$ ./install.sh\n✗ pnpm not found. Run: npm install -g pnpm@10.12.1 (or pass --tarball <url> --sha256 <hex>)");
});

test("an export the package does not have is a SyntaxError when the module loads", async () => {
  const run = await main("missing-export");
  assert.equal(run.status, 1);
  assert.equal(run.text, "SyntaxError: The requested module '@omega/core' does not provide an export named 'createOmegaApp'");
});

test("a package the root does not list (@omega/agent-server) does not resolve by name from the checkout's root, and @omega/core not from outside it", async () => {
  assert.equal(
    (await main("unlinked-package")).text,
    "Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@omega/agent-server' imported from <your file>"
  );
  assert.equal(
    (await main("outside-checkout")).text,
    "Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@omega/core' imported from <your file>"
  );
});

test("the fix: a file anywhere imports a package's build by absolute path", async () => {
  const sdk = await main("by-path");
  assert.equal(sdk.status, 0);
  assert.equal(
    sdk.text,
    '$ cat my-agent.mjs\nimport { runAgent } from "<checkout>/packages/sdk/dist/index.js";\n' +
      "console.log(`runAgent: ${typeof runAgent}`);\n\n$ node my-agent.mjs\nrunAgent: function"
  );
  const core = importByPath("core", "createOmega");
  assert.equal(core.status, 0);
  assert.match(core.text, /\ncreateOmega: function$/);
});
