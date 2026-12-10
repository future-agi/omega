// The script behind the team example's "What the reviewer sees" block: the tools and the system
// prompt of the reviewer's first request, recorded under wire replay. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/tool-forge/team-builds-tools-model-view.ts
import { withReplay } from "@omega/core/testing";
import { ANALYST, RECORDED } from "./team-builds-tools-output.ts";
import { main as example } from "./team-builds-tools.ts";

export async function main(): Promise<string[]> {
  const print = console.log;
  console.log = () => {}; // the example prints its report; this script prints one request
  try {
    const { requests } = await withReplay({ exchanges: RECORDED }, () => example("openai:gpt-4o-mini"));
    const first = requests[ANALYST.length]!.view; // the reviewer's first request
    const system = first.system.split("\n").map((line) => (line ? `  ${line}` : ""));
    return [`tools: ${first.tools.join(", ")}`, "system:", ...system];
  } finally {
    console.log = print;
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
