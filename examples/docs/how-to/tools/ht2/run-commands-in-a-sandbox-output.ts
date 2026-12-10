// The command behind the "Run commands in a sandbox" page's check. It builds a small workspace (a
// passing test and a build folder), puts a token in THIS process's environment, and runs the example
// against two recorded OpenAI replies (no key, no network). The model asks for three commands in
// one turn: the test, an `rm -rf` of the build folder, and an `echo` of the token.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht2/run-commands-in-a-sandbox-output.ts
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./run-commands-in-a-sandbox.ts";

const MODEL = "openai:gpt-4o-mini";

export const COMMANDS = ["node test.mjs", "rm -rf build", "echo token=${DEPLOY_TOKEN:-unset}"];

export const RECORDED = [
  replyExchange(
    MODEL,
    {
      id: "01",
      toolCalls: COMMANDS.map((command, index) => ({ id: `call_${index + 1}`, name: "shell", arguments: { command } }))
    },
    { tools: ["shell"] }
  ),
  replyExchange(
    MODEL,
    { id: "02", text: "The tests pass. Deleting build was refused, and the shell sees no deploy token." },
    { toolResultIncludes: ["PASS 3 tests", "command-approval", "token=unset"] }
  )
];

/** A workspace with a passing test and a build folder, in a real (not symlinked) temp directory. */
export async function createWorkspace() {
  const workspace = await mkdtemp(join(realpathSync(tmpdir()), "omega-howto-sandbox-"));
  await writeFile(join(workspace, "test.mjs"), 'console.log("PASS 3 tests");\n');
  await mkdir(join(workspace, "build"));
  await writeFile(join(workspace, "build", "app.js"), "// built\n");
  return workspace;
}

export async function main() {
  process.env.DEPLOY_TOKEN ??= "demo-token-in-the-parent-process";
  const workspace = await createWorkspace();
  try {
    const { result, requests } = await withReplay({ exchanges: RECORDED }, () => example(workspace));
    const buildKept = existsSync(join(workspace, "build", "app.js"));
    console.log(`build folder still there: ${buildKept}`);
    return { result, requests, buildKept };
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
