// The command behind the output block of the repair-loop options example: it runs the example with
// the scripted stand-in model its test uses (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-evolve/options/tb-repair-output.ts
import { ScriptedTerminalAgent } from "./scripted-terminal-agent.ts";
import { main as example } from "./tb-repair.ts";

export async function main() {
  return example(new ScriptedTerminalAgent());
}

if (process.argv[1] === import.meta.filename) await main();
