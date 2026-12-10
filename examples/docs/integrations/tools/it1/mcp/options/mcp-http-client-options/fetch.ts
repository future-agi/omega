// McpHttpClientOptions: `fetch` replaces the function the client sends every request with.
import { McpHttpClient } from "@omega/core";

export async function main(url: string) {
  const sent: string[] = [];
  const logged: typeof fetch = async (input, init) => {
    const { method } = JSON.parse(String(init?.body)) as { method: string };
    sent.push(method); // (1)
    return fetch(input, init); // (2)
  };
  const client = new McpHttpClient({ url, fetch: logged });
  await client.listTools();
  await client.close();
  return sent;
}

if (process.argv[1] === import.meta.filename) console.log(await main("http://127.0.0.1:8080/mcp"));
