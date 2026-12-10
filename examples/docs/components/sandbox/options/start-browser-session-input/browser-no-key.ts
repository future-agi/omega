// Run browser.ts against a stand-in Docker CLI, which creates and removes each launch's own network,
// records each `run` argv and fails it as a CLI with no daemon does, and print the flags each session
// was given.
import { standInContainerCli } from "../../stand-in-container-cli.ts";
import { main as example } from "./browser.ts";

export async function main() {
  const cli = await standInContainerCli([], { networks: true });
  try {
    const outcomes = await example(cli.path);
    const flags = await cli.runFlags();
    for (const [index, label] of Object.keys(outcomes).entries()) {
      console.log(`${label}: ${outcomes[label]}`);
      console.log(`  ${flags[index]}`);
    }
    return { outcomes, flags };
  } finally {
    await cli.remove();
  }
}

if (process.argv[1] === import.meta.filename) await main();
