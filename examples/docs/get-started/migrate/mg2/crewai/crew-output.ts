// The output block of "Migrate from CrewAI": crew.ts against two recorded OpenAI replies (no key, no
// network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/get-started/migrate/mg2/crewai/crew-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./crew.ts";

const MODEL = "openai:gpt-4o-mini";
const BULLETS = "- Agents call tools\n- Agents keep memory\n- Agents hand off work";

export const RECORDED = [
  replyExchange(MODEL, { id: "01", text: BULLETS }, {
    userIncludes: ["Research AI agents. Expected output: 3 bullet points about it."]
  }),
  replyExchange(
    MODEL,
    { id: "02", text: "# AI agents\n## Tools\n## Memory\n## Handoffs" },
    { userIncludes: ["Expand each point into a report section on AI agents:", "- Agents keep memory"] }
  )
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
