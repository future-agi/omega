// A sandbox-runtime tool is tested and run as a subprocess in the sandbox: it reads the sandbox's
// files and does not see the host environment. A pure forged tool runs in-process, in a forged node:vm
// context with no `process`, so it does not see it either. Without a sandbox, a
// sandbox-runtime tool is refused rather than run in-process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RuntimeToolForge } from "@omega/core";
import { main } from "./sandboxed-tool.ts";

test("the sandboxed tool reads files in the sandbox and cannot see the host's variables", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    'adopted=true; count_errors(app.log) = {"errors":3,"secretVisible":false}',
    'without a sandbox: adopted=false; forge-sandbox: tool declared runtime:"sandbox" but no sandbox is wired/authorized'
  ]);
});

test("for contrast, a pure forged tool runs in your process but has no process.env: its test fails", async () => {
  process.env.DEMO_SECRET = "only-in-the-host";
  try {
    const forge = new RuntimeToolForge({
      codegen: {
        generate: () => ({
          code: "function peek(input) { return { secretVisible: process.env.DEMO_SECRET !== undefined, k: input.k }; }",
          description: "Reads an environment variable.",
          tests: [{ name: "runs", input: { k: 1 }, assertion: "matches", expected: "secretVisible" }],
          inputSchema: { k: { type: "number" } }
        })
      }
    });
    const outcome = await forge.forge({ capability: "peek", reason: "", turn: 1 });
    assert.equal(outcome.adopted, false);
    assert.equal(forge.getRegisteredTool("peek"), undefined);
    assert.equal(JSON.stringify(outcome).includes("only-in-the-host"), false);
  } finally {
    delete process.env.DEMO_SECRET;
  }
});
