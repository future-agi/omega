// The output block under "Minimal example" on integrations/models/aws-bedrock: runs aws-bedrock.ts
// against the Bedrock stand-in (no key, no network), which answers in Bedrock's event-stream frames
// and checks each SigV4 signature, and prints where each request went and what it carried.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./aws-bedrock.ts";
import { KEYS, awsEnvironment, bedrockStandIn } from "./bedrock-stand-in.ts";

type Json = Record<string, unknown>;

export async function main(): Promise<string[]> {
  const restoreEnv = awsEnvironment({ AWS_ACCESS_KEY_ID: KEYS.accessKeyId, AWS_SECRET_ACCESS_KEY: KEYS.secretAccessKey, AWS_REGION: "us-east-1" });
  const standIn = bedrockStandIn([
    { toolUse: { id: "tooluse_1", name: "get_weather", input: "{\"city\":\"Lisbon\"}" } },
    { text: "In Lisbon today it is sunny and 24 degrees." }
  ], "us-east-1");
  const log = console.log;
  console.log = () => {};
  try {
    const result = await example();
    const lines: string[] = [];
    standIn.requests.forEach((request, index) => {
      const body = request.body as Json;
      const tools = ((body.toolConfig as Json | undefined)?.tools as Json[] | undefined ?? []).map((entry) => (entry.toolSpec as Json).name);
      const last = (body.messages as Json[]).at(-1) as { role: string; content: Json[] };
      lines.push(`request ${index + 1}: POST ${request.url}`);
      lines.push(`  signed headers: ${request.signedHeaders}`);
      lines.push(`  tools [${tools.join(", ")}], last message: ${last.role} ${Object.keys(last.content[0]!).join(", ")}`);
    });
    lines.push(`answer: ${result.content}`);
    lines.push(`usage: ${result.usage?.inputTokens} input and ${result.usage?.outputTokens} output tokens over ${standIn.requests.length} calls`);
    return lines;
  } finally {
    console.log = log;
    standIn.restore();
    restoreEnv();
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
