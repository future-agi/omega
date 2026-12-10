// The three options of createDefaultWebSearchTool, shown through resolveDefaultWebSearchPort, which
// takes the same options and returns the port the tool wraps together with the provider it chose.
import { resolveDefaultWebSearchPort, type SearchFetch } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const hosts: string[] = [];
  const throughProxy: SearchFetch = (url, init) => {
    hosts.push(new URL(url).host); // (1) a proxy, a custom agent or a test double goes here
    return fetch(url, init);
  };

  const choices = {
    fromEnv: resolveDefaultWebSearchPort({ env }), // (2)
    pinned: resolveDefaultWebSearchPort({ env, preferred: "tavily" }), // (3)
    pinnedNoKey: resolveDefaultWebSearchPort({ env: {}, preferred: "tavily" }), // (4)
    proxied: resolveDefaultWebSearchPort({ env, fetchImpl: throughProxy }) // (5)
  };

  const lines: string[] = [];
  for (const [label, { providerId, port, note }] of Object.entries(choices)) {
    const results = await port.search("node test runner", { count: 2 });
    lines.push(`${label}: ${providerId}, ${results.length} results; ${note}`);
  }
  lines.push(`fetchImpl saw: ${hosts.join(", ")}`);
  for (const line of lines) console.log(line);
  return { choices, lines, hosts };
}

if (process.argv[1] === import.meta.filename) await main();
