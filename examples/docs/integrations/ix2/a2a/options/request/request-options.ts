// A2AClientRequestOptions: per-call settings that override the client's for one request.
import { A2AClientError, A2AHttpClient } from "@omega/core";

export async function main(cardUrl: string) {
  const headers = { Authorization: "Bearer fx-token" };
  const client = new A2AHttpClient({ agentCardUrl: cardUrl, headers });

  const first = await client.sendMessage(
    { content: "100 USD to EUR" },
    { rpcId: "quote-1", headers: { "x-request-id": "req-1" } } // (1)
  );
  console.log(`rpcId: ${first.request.id}`);

  try {
    await client.sendMessage({ content: "100 USD to EUR" }, {
      headers: { Authorization: "Basic dXNlcjpwYXNz" }, // (2)
      authPolicy: "enforce"
    });
  } catch (error) {
    if (!(error instanceof A2AClientError)) throw error;
    const code = error.details.authPolicy?.issues[0]?.code;
    console.log(`basic credentials, enforce for this call: ${code}`);
  }

  const inspected = await client.sendMessage(
    { content: "100 USD to EUR" },
    { signaturePolicy: "inspect" } // (3)
  );
  const { ok, signatureCount } = inspected.agentCardSignature!;
  console.log(`signature inspected: ok ${ok}, signed ${signatureCount}`);

  const controller = new AbortController();
  controller.abort(); // (4)
  try {
    await client.sendMessage({ content: "100 USD to EUR" }, { signal: controller.signal });
  } catch (error) {
    console.log(`aborted: ${(error as Error).name}`);
  }
}
