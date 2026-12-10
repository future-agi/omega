// A remote A2A agent as one of your agent's tools: the tool sends the request over A2A and returns
// the task's answer, so the model sees the remote agent's reply as an ordinary tool result.
import { A2AHttpClient, runAgent, tool } from "@omega/core";

export function createFxDesk(cardUrl: string, token = process.env.FX_DESK_TOKEN) {
  return new A2AHttpClient({
    agentCardUrl: cardUrl,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    authPolicy: "enforce"
  });
}

export function askFxDesk(client: A2AHttpClient) {
  return tool({
    name: "ask_fx_desk",
    description: 'Ask the FX desk agent to convert an amount, such as "100 USD to EUR".',
    inputSchema: { request: "string" },
    execute: async ({ request }: { request: string }) => {
      const { result } = await client.sendMessage({ content: request }); // (1)
      const task = result as { id: string; artifacts?: { parts: { text?: string }[] }[] };
      const parts = (task.artifacts ?? []).flatMap((artifact) => artifact.parts); // (2)
      return { taskId: task.id, answer: parts.map((part) => part.text).join("\n") };
    }
  });
}

export async function main(fxDesk: A2AHttpClient) {
  const result = await runAgent(
    {
      name: "Travel desk",
      instructions: "For any currency conversion, call ask_fx_desk and answer from its reply.",
      model: "openai:gpt-4o-mini",
      tools: [askFxDesk(fxDesk)] // (3)
    },
    "I have 250 US dollars. How many euros is that?"
  );
  console.log(result.content);
  return result;
}
