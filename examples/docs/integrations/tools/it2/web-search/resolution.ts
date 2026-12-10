// Which search provider createDefaultWebSearchTool picks, for fourteen environments. It calls
// resolveSearchProvider, which only reads the environment you pass and sends no request.
import { resolveSearchProvider } from "@omega/core";

type Case = readonly [string, Parameters<typeof resolveSearchProvider>[0]];

const KEY = "placeholder-key";
const GOOGLE = { GOOGLE_SEARCH_API_KEY: KEY, GOOGLE_SEARCH_CX: "placeholder-engine-id" };

export const CASES: readonly Case[] = [
  ["no keys", { env: {} }],
  ["BRAVE_API_KEY", { env: { BRAVE_API_KEY: KEY } }],
  ["TAVILY_API_KEY", { env: { TAVILY_API_KEY: KEY } }],
  ["EXA_API_KEY", { env: { EXA_API_KEY: KEY } }],
  ["BRAVE_API_KEY, TAVILY_API_KEY", { env: { BRAVE_API_KEY: KEY, TAVILY_API_KEY: KEY } }],
  ["BRAVE_API_KEY, PARALLEL_API_KEY", { env: { BRAVE_API_KEY: KEY, PARALLEL_API_KEY: KEY } }],
  ["GOOGLE_SEARCH_API_KEY, GOOGLE_SEARCH_CX", { env: GOOGLE }],
  ["OMEGA_SEARCH_PROVIDER=google, GOOGLE_SEARCH_API_KEY, GOOGLE_SEARCH_CX", {
    env: { ...GOOGLE, OMEGA_SEARCH_PROVIDER: "google" }
  }],
  ["OMEGA_SEARCH_PROVIDER=google, GOOGLE_SEARCH_API_KEY", {
    env: { OMEGA_SEARCH_PROVIDER: "google", GOOGLE_SEARCH_API_KEY: KEY }
  }],
  ["OMEGA_SEARCH_PROVIDER=tavily, BRAVE_API_KEY, TAVILY_API_KEY", {
    env: { OMEGA_SEARCH_PROVIDER: "tavily", BRAVE_API_KEY: KEY, TAVILY_API_KEY: KEY }
  }],
  ["OMEGA_SEARCH_PROVIDER=exa, TAVILY_API_KEY", {
    env: { OMEGA_SEARCH_PROVIDER: "exa", TAVILY_API_KEY: KEY }
  }],
  ["OMEGA_SEARCH_PROVIDER=searxng, SEARXNG_URL", {
    env: { OMEGA_SEARCH_PROVIDER: "searxng", SEARXNG_URL: "http://127.0.0.1:8888" }
  }],
  ["OMEGA_SEARCH_PROVIDER=bing", { env: { OMEGA_SEARCH_PROVIDER: "bing" } }],
  ['preferred: "exa", OMEGA_SEARCH_PROVIDER=tavily, both keys', {
    preferred: "exa",
    env: { OMEGA_SEARCH_PROVIDER: "tavily", TAVILY_API_KEY: KEY, EXA_API_KEY: KEY }
  }]
];

export async function main() {
  const lines: string[] = [];
  for (const [label, options] of CASES) {
    const { providerId, port, note } = resolveSearchProvider(options);
    lines.push(label, `  -> ${providerId} (${port?.id}): ${note}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
