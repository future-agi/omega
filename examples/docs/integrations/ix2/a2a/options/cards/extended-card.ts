// A2AExtendedAgentCardInput: fetch the fuller Agent Card an agent shows to authenticated callers,
// over each binding, and choose whether it replaces the card the client already has.
import { A2AHttpClient, type A2AExtendedAgentCardInput } from "@omega/core";

export async function main(cardUrl: string) {
  const headers = { Authorization: "Bearer fx-token" };
  const inputs: [string, A2AExtendedAgentCardInput][] = [
    ["json-rpc", {}], // (1)
    ["legacy-json-rpc", { mode: "legacy-json-rpc" }],
    ["http", { mode: "http", tenant: "acme" }], // (2)
    ["legacy-http", { mode: "legacy-http" }],
    ["keep the card", { replaceCachedCard: false }] // (3)
  ];
  for (const [label, input] of inputs) {
    const client = new A2AHttpClient({ agentCardUrl: cardUrl, headers });
    const extended = await client.fetchExtendedAgentCard(input);
    const { pathname, search } = new URL(extended.url);
    const where = extended.request?.method ?? `${pathname}${search}`;
    const skills = (extended.card.skills as unknown[]).length;
    const cached = ((await client.fetchAgentCard()).card.skills as unknown[]).length;
    console.log(`${label.padEnd(16)} ${where}: ${skills} skills; the client's card has ${cached}`);
  }
}
