// The commands behind the Skills page's output blocks: minimal.ts against the skill pack in this
// directory and a recorded OpenAI reply. With `--model-view` it prints the system prompt instead.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/tools/it1/skills/minimal-output.ts
import { fileURLToPath } from "node:url";
import { withReplay } from "@omega/core/testing";
import { main as example } from "./minimal.ts";
import { ANSWER } from "./replies.ts";

export const SKILL_PACK = fileURLToPath(new URL("./skill-pack", import.meta.url));

export async function main() {
  return withReplay({ exchanges: ANSWER }, () => example(SKILL_PACK));
}

export async function modelView(): Promise<string> {
  const print = console.log;
  console.log = () => {};
  try {
    const { requests } = await main();
    return `system: ${requests[0]!.view.system}\ntools: ${requests[0]!.view.tools.length > 0 ? requests[0]!.view.tools.join(", ") : "(none)"}`;
  } finally {
    console.log = print;
  }
}

if (process.argv[1] === import.meta.filename) {
  if (process.argv.includes("--model-view")) console.log(await modelView());
  else await main();
}
