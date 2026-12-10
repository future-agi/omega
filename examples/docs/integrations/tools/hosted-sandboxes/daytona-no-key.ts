// Run daytona.ts with no account and no network: a fake Daytona server on localhost executes the
// commands. The provider code is the real one; only the URL and key differ.
import { startFakeDaytona } from "@omega/sandbox-hosted-provider/testing";
import { main as example } from "./daytona.ts";

export async function main() {
  const fake = await startFakeDaytona();
  try {
    return await example({ apiKey: fake.apiKey, apiUrl: fake.url });
  } finally {
    await fake.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
