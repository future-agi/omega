// Point the store at a named database with a user and password, and watch every request it sends.
import { Neo4jMemoryStore } from "@omega/memory";

export async function main(password: string) {
  const sent: string[] = [];
  const store = await Neo4jMemoryStore.open({
    neo4j: {
      url: "http://127.0.0.1:7474", // (1)
      database: "memory", // (2)
      username: "neo4j", // (3)
      password,
      fetch: (input, init) => {
        sent.push(`${init?.method} ${input}`); // (4)
        return fetch(input, init);
      }
    }
  });
  await store.put({ scope: "global", content: "Keep all receipts.", tags: [], importance: 0.5 });
  await store.close();
  return sent;
}

if (process.argv[1] === import.meta.filename) console.log(await main(process.env.NEO4J_PASSWORD ?? ""));
