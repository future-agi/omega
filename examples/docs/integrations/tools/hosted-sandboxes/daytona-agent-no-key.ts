// Run daytona-agent.ts with no account, no model key and no network: a scripted model asks for the
// program and a fake Daytona server executes it.
import { scriptedModel } from "@omega/core/testing";
import { startFakeDaytona } from "@omega/sandbox-hosted-provider/testing";
import { main as example } from "./daytona-agent.ts";

export const SOURCE = "print(*[n * n for n in range(1, 6)])\n";

export async function main() {
  const fake = await startFakeDaytona();
  try {
    const model = scriptedModel({
      id: "scripted",
      turns: [
        { content: "", toolCalls: [{ id: "call_1", name: "run_python", arguments: { source: SOURCE } }] },
        "The program printed 1 4 9 16 25."
      ]
    });
    return await example(model, { apiKey: fake.apiKey, apiUrl: fake.url });
  } finally {
    await fake.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
