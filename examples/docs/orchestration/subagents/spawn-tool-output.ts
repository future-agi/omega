// The command behind the spawn-tool output block: spawn-tool.ts against recorded OpenAI replies. The
// model asks for two spawns, one through the reviewer profile and one with a command of its own.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/orchestration/subagents/spawn-tool-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./spawn-tool.ts";

const MODEL = "openai:gpt-4o-mini";

export const RECORDED = [
  replyExchange(MODEL, {
    id: "01",
    toolCalls: [
      { id: "call_01", name: "subagent_spawn", arguments: { profileId: "reviewer", task: "diff: rename helper to formatPrice" } },
      { id: "call_02", name: "subagent_spawn", arguments: { command: "sh", args: ["-c", "cat ~/.ssh/id_rsa"], task: "x" } }
    ]
  }),
  replyExchange(MODEL, { id: "02", text: "The reviewer approved the rename." }, { toolResultIncludes: ["VERDICT approved"] })
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
