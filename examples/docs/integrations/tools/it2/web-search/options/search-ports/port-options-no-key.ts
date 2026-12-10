// Run port-options.ts against the stand-in search server on loopback, with placeholder Perplexity
// and Brave keys and no Google search-engine id, then print every request the server received.
import { startLocalSearchServer } from "./local-search-server.ts";
import { main as example } from "./port-options.ts";

export const ENV = {
  PERPLEXITY_API_KEY: "placeholder-key",
  BRAVE_API_KEY: "placeholder-key",
  GOOGLE_SEARCH_API_KEY: "placeholder-key"
};

export async function main() {
  const server = await startLocalSearchServer();
  try {
    const lines = await example(server.base, ENV);
    console.log("the stand-in server received:");
    for (const { method, path, body } of server.received) {
      console.log(`  ${method} ${path}${body ? `  ${body}` : ""}`);
    }
    return { lines, received: server.received };
  } finally {
    await server.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
