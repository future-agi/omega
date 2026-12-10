// Run e2b.ts with no account and no network: a fake E2B server on localhost executes the commands.
import { startFakeE2B } from "@omega/sandbox-hosted-provider/testing";
import { main as example } from "./e2b.ts";

export async function main() {
  const fake = await startFakeE2B();
  try {
    return await example({ apiKey: fake.apiKey, apiUrl: fake.url, envdUrl: (id) => `${fake.url}/envd/${id}` });
  } finally {
    await fake.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
