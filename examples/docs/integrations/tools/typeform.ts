// Typeform: an agent that reads the latest responses to a form and summarises them. Reads run freely; the
// follow-up form it proposes waits for approveTool, which here approves form creation and refuses every other write.
import { createTypeformTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.TYPEFORM_TOKEN;
  if (!token) throw new Error("Set TYPEFORM_TOKEN to a Typeform personal access token for a test account.");
  const typeform = createTypeformTools({ token }); // (1)

  const result = await runAgent(
    {
      name: "Surveys",
      instructions: "Find the form the user names, read its latest responses, summarise them in two sentences, then create a one-question follow-up form.",
      model: "openai:gpt-4o-mini",
      tools: typeform
    },
    "Summarise the latest responses to the customer survey and create a follow-up form.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "typeform_create_form"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "new forms are allowed" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
