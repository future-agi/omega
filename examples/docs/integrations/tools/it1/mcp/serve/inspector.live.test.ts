// The MCP Inspector's CLI (the MCP project's own debugging client) against `omega mcp serve`, started
// from an `mcpServers` config like the one a desktop client reads. The live test downloads the
// Inspector with npx, so it runs only when you ask for it:
//
//   OMEGA_LIVE_MCP=1 node --import tsx --import ./examples/docs/_shared/preload.ts --test \
//     examples/docs/integrations/tools/it1/mcp/serve/inspector.live.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CLI, SPEC } from "./agent-cli.ts";

const CONFIG = fileURLToPath(new URL("./client-config.json", import.meta.url));

/** client-config.json with the checkout's built CLI in place of `omega` and the real spec path. */
async function checkoutConfig() {
  const config = JSON.parse(await readFile(CONFIG, "utf8"));
  const entry = config.mcpServers.support;
  return { mcpServers: { support: { command: process.execPath, args: [CLI, ...entry.args.slice(0, -1), SPEC] } } };
}

test("the page's client config starts `omega mcp serve --spec <file>`", async () => {
  const { mcpServers } = await checkoutConfig();
  assert.deepEqual(mcpServers.support.args.slice(1), ["mcp", "serve", "--spec", SPEC]);
});

test("live: the MCP Inspector CLI lists and calls the served agent", { skip: process.env.OMEGA_LIVE_MCP !== "1" && "set OMEGA_LIVE_MCP=1" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "omega-inspector-"));
  try {
    const file = join(dir, "mcp.json");
    await writeFile(file, JSON.stringify(await checkoutConfig()));
    const inspector = async (...args: string[]) =>
      JSON.parse((await promisify(execFile)("npx", ["-y", "@modelcontextprotocol/inspector@2.9.0", "--cli", "--config", file, "--server", "support", ...args], { timeout: 180_000 })).stdout);
    const listed = await inspector("--method", "tools/list");
    assert.deepEqual(listed.tools.map((entry: { name: string }) => entry.name), ["ask_support"]);
    const called = await inspector("--method", "tools/call", "--tool-name", "ask_support", "--tool-arg", "input=Where is order A-1001?");
    assert.deepEqual(called, { content: [{ type: "text", text: "Echo: Where is order A-1001?" }], isError: false });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
