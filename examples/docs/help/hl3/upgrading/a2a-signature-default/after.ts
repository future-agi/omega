import { A2AHttpClient } from "@omega/core";

// Watch a publisher's key rollout: send to the FX desk, and read whether its card verified.
export async function main(cardUrl: string, key: string) {
  const client = new A2AHttpClient({
    agentCardUrl: cardUrl,
    headers: { Authorization: "Bearer fx-token" },
    signaturePolicy: { mode: "inspect", trustedKeys: { "fx-2026": key } }
  });
  const exchange = await client.sendMessage({ content: "100 USD to EUR" });
  return { sent: true, verified: exchange.agentCardSignature?.ok };
}
