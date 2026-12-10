// authPolicy: what the client checks against the card's security before it sends anything. The FX
// desk's card asks for a bearer token.
import {
  A2AClientError,
  A2AHttpClient,
  createA2AAgentCardAuthProfile,
  type A2AAuthPolicyInput
} from "@omega/core";

type Case = [label: string, cardUrl: string, policy?: A2AAuthPolicyInput, token?: string];

export async function main(securedCardUrl: string, openCardUrl: string) {
  const cases: Case[] = [
    ["off, no token", securedCardUrl], // (1)
    ["inspect, no token", securedCardUrl, "inspect"], // (2)
    ["inspect, token", securedCardUrl, "inspect", "fx-token"],
    ["enforce, no token", securedCardUrl, "enforce"], // (3)
    ["open card, required", openCardUrl, { mode: "enforce", requireAuthentication: true }] // (4)
  ];
  for (const [label, agentCardUrl, authPolicy, token] of cases) {
    const client = new A2AHttpClient({
      agentCardUrl,
      ...(authPolicy !== undefined ? { authPolicy } : {}),
      ...(token !== undefined ? { headers: { Authorization: `Bearer ${token}` } } : {})
    });
    try {
      const exchange = await client.sendMessage({ content: "100 USD to EUR" });
      const report = exchange.authPolicy?.ok ?? "no report";
      console.log(`${label.padEnd(20)} sent; report ok: ${report}`);
    } catch (error) {
      if (!(error instanceof A2AClientError)) throw error;
      const codes = error.details.authPolicy?.issues.map((issue) => issue.code);
      const outcome = codes ? `refused before sending: ${codes}` : error.message;
      console.log(`${label.padEnd(20)} ${outcome}`);
    }
  }

  const profile = createA2AAgentCardAuthProfile({
    securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
    security: [{ bearer: [] }, {}] // (5)
  });
  const { requiresAuthentication, allowsAnonymous } = profile;
  console.log(`bearer or none: requires ${requiresAuthentication}, anonymous ${allowsAnonymous}`);
}
