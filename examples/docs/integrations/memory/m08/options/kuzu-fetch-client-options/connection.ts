// Reach a Kuzu API server behind a proxy that checks a bearer token, and watch every request.
import { KuzuMemoryStore } from "@omega/memory";

export async function main(token: string) {
  const sent: string[] = [];
  const store = await KuzuMemoryStore.open({
    kuzu: {
      url: "http://127.0.0.1:8000", // (1)
      authorization: `Bearer ${token}`, // (2)
      fetch: (input, init) => {
        sent.push(`${init?.method} ${input}`); // (3)
        return fetch(input, init);
      }
    }
  });
  await store.put({ scope: "global", content: "Keep all receipts.", tags: [], importance: 0.5 });
  await store.close();
  return sent;
}

if (process.argv[1] === import.meta.filename) console.log(await main(process.env.KUZU_PROXY_TOKEN ?? ""));
