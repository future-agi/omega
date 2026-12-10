// The output block of "Migrate from the OpenAI Agents SDK": homework.ts against three recorded OpenAI
// replies (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/get-started/migrate/mg2/openai-agents/homework-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./homework.ts";

const MODEL = "openai:gpt-4o-mini";

/** Triage hands off; the history tutor calls its tool, then answers from the tool's result. */
export const RECORDED = [
  replyExchange(
    MODEL,
    {
      id: "01",
      toolCalls: [
        {
          id: "call_01",
          name: "omega_handoff",
          arguments: { agent: "history-tutor", reason: "A history question about Rome." }
        }
      ]
    },
    { tools: ["ask_agent", "ask_agent_result", "omega_handoff"], userIncludes: ["Why did the Roman Empire fall?"] }
  ),
  replyExchange(
    MODEL,
    { id: "02", toolCalls: [{ id: "call_02", name: "history_fun_fact", arguments: {} }] },
    { tools: ["history_fun_fact", "ask_agent", "ask_agent_result"], userIncludes: ["Handoff context: A history question about Rome."] }
  ),
  replyExchange(
    MODEL,
    {
      id: "03",
      text: "Rome fell to overstretch, civil war and invasions. Fun fact: sharks are older than trees."
    },
    { toolResultIncludes: ["Sharks are older than trees."] }
  )
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
