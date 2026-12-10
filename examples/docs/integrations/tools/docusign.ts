// DocuSign: an agent that drafts an envelope from a template and sends it. Reads run freely; every write
// waits for approveTool, which here approves creating a draft and sending, and refuses everything else,
// voiding included.
import { createDocuSignTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.DOCUSIGN_ACCESS_TOKEN;
  const baseUri = env.DOCUSIGN_BASE_URI;
  const accountId = env.DOCUSIGN_ACCOUNT_ID;
  if (!token || !baseUri || !accountId) throw new Error("Set DOCUSIGN_ACCESS_TOKEN, DOCUSIGN_BASE_URI and DOCUSIGN_ACCOUNT_ID.");
  const docusign = createDocuSignTools({ token, baseUri, accountId }); // (1)

  const result = await runAgent(
    {
      name: "Contracts",
      instructions: "Create the envelope as a draft, then send it. Void nothing.",
      model: "openai:gpt-4o-mini",
      tools: docusign
    },
    "Send the NDA template (id nda-template) to Ada Lovelace, ada@example.com, as the Signer.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "docusign_create_envelope_from_template" || request.toolName === "docusign_send_envelope"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "a draft or a send the user asked for" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
