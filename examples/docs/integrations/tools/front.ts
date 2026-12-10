// Front: an agent that triages one shared inbox. It lists the unassigned conversations, reads the newest
// messages of the first, leaves an internal comment, assigns it to a teammate and tags it. Reads run
// freely; every write waits for approveTool, which here approves the comment, the assignment, the tag and
// the reply, and refuses everything else. The reply is customer-visible, so it is risk critical.
import { createFrontTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.FRONT_API_TOKEN;
  if (!token) throw new Error("Set FRONT_API_TOKEN to a Front API token or OAuth access token for a test company.");
  const front = createFrontTools({ token, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Triage",
      instructions: "Triage the unassigned conversations of one inbox. Comment internally, assign, tag, then reply to the customer.",
      model: "openai:gpt-4o-mini",
      tools: front
    },
    "Triage the newest unassigned conversation in inbox inb_1a2b.",
    {
      approveTool: (request) => {
        const approved = ["front_add_comment", "front_assign_conversation", "front_tag_conversation", "front_send_reply"].includes(request.toolName); // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "within the triage policy" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
