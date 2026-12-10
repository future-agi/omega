// Run conformance.ts with no account and no network, against a fake Daytona server.
import { startFakeDaytona } from "@omega/sandbox-hosted-provider/testing";
import { main as example } from "./conformance.ts";

export async function main() {
  const fake = await startFakeDaytona();
  try {
    return await example({ apiKey: fake.apiKey, apiUrl: fake.url });
  } finally {
    await fake.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
