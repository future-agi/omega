// The provider ports built directly, for the options the environment never sets: a self-hosted
// base URL, another endpoint, a request timeout and another Perplexity model. `base` stands for
// your own SearXNG instance or a gateway in front of the vendors.
import {
  createBraveSearchPort,
  createDuckDuckGoSearchPort,
  createGoogleSearchPort,
  createPerplexitySearchPort,
  createSearxngSearchPort
} from "@omega/core";

export async function main(
  base = "http://127.0.0.1:8080",
  env: Record<string, string | undefined> = process.env
) {
  const ports = {
    searxng: createSearxngSearchPort({ baseUrl: base }), // (1)
    perplexity: createPerplexitySearchPort({
      apiKey: env.PERPLEXITY_API_KEY ?? "",
      model: "sonar-pro", // (2)
      endpoint: `${base}/perplexity`
    }),
    duckduckgo: createDuckDuckGoSearchPort({
      endpoint: `${base}/ddg/`,
      htmlEndpoint: `${base}/ddg-html/` // (3)
    }),
    brave: createBraveSearchPort({
      apiKey: env.BRAVE_API_KEY ?? "",
      endpoint: `${base}/slow`,
      timeoutMs: 300 // (4)
    })
  };

  const lines: string[] = [];
  for (const [name, port] of Object.entries(ports)) {
    try {
      const results = await port.search("node test runner", { count: 2 });
      const found = results.map((result) => `${result.title} <${new URL(result.url).host}>`);
      lines.push(`${name}: ${found.join("; ")}`);
    } catch (error) {
      lines.push(`${name}: failed: ${(error as Error).message}`);
    }
  }
  try {
    createGoogleSearchPort({
      apiKey: env.GOOGLE_SEARCH_API_KEY ?? "",
      cx: env.GOOGLE_SEARCH_CX ?? ""
    });
  } catch (error) {
    lines.push(`google: ${(error as Error).message}`); // (5)
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
