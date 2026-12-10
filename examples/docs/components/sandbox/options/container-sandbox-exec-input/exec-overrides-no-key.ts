// Run exec-overrides.ts against a stand-in Docker CLI, which records each `run` argv and fails it
// as a CLI with no daemon does, and print the flags each command was given.
import { standInContainerCli } from "../../stand-in-container-cli.ts";
import { main as example } from "./exec-overrides.ts";

export async function main() {
  const cli = await standInContainerCli(["NPM_TOKEN"]);
  process.env.NPM_TOKEN = "npm-demo-token";
  try {
    const outcomes = await example(cli.path);
    const flags = await cli.runFlags();
    const [defaults, overrides] = flags;
    console.log(`defaults:     ${outcomes.defaults}`);
    console.log(`  ${defaults}`);
    console.log(`overrides:    ${outcomes.overrides}`);
    console.log(`  ${overrides}`);
    console.log(`extraRunArgs: ${outcomes.extraRunArgs}, ${flags.length} run calls in all`);
    return { outcomes, flags, env: await cli.runEnv(), calls: await cli.calls() };
  } finally {
    delete process.env.NPM_TOKEN;
    await cli.remove();
  }
}

if (process.argv[1] === import.meta.filename) await main();
