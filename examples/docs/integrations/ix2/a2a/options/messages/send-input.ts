// A2ASendMessageInput: the three ways to give the message, and the fields around it. Each call prints
// the message the remote agent received.
import { A2AHttpClient, type A2ASendMessageInput } from "@omega/core";

export async function main(client: A2AHttpClient, received: () => Record<string, unknown>) {
  const inputs: [string, A2ASendMessageInput][] = [
    ["content", { content: "100 USD to EUR" }], // (1)
    ["content parts", {
      content: [
        { type: "text", text: "100 USD to EUR" },
        { type: "event", name: "trip", payload: { id: "T-9" } } // (2)
      ]
    }],
    ["parts", { parts: [{ kind: "text", text: "100 USD to EUR" }] }], // (3)
    ["message", { message: { role: "user", parts: [{ kind: "text", text: "100 USD to EUR" }] } }],
    ["follow-up", {
      content: "And in GBP?",
      contextId: "ctx-task-1", // (4)
      taskId: "task-1",
      messageId: "msg-2",
      metadata: { channel: "web" }
    }],
    ["configuration", {
      content: "100 USD to EUR",
      configuration: { blocking: true, acceptedOutputModes: ["text/plain"] }, // (5)
      params: { metadata: { tenant: "acme" } } // (6)
    }]
  ];
  for (const [label, input] of inputs) {
    await client.sendMessage(input);
    const { message, ...rest } = received();
    const { messageId, ...shown } = message as Record<string, unknown>;
    const generated = typeof messageId === "string" && messageId.startsWith("a2a_msg");
    const id = generated ? "a2a_msg_…" : messageId;
    console.log(`${label}: ${JSON.stringify({ messageId: id, ...shown })}`);
    if (Object.keys(rest).length > 0) console.log(`  also: ${JSON.stringify(rest)}`);
  }
}
