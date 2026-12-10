// Run env-preferred-fetch.ts with Brave and Tavily keys set (placeholders) and both backends
// answered from recorded responses, so nothing leaves the process.
import { withSearchBackends } from "../../search-backends.ts";
import { main as example } from "./env-preferred-fetch.ts";

export const ENV = { BRAVE_API_KEY: "placeholder-key", TAVILY_API_KEY: "placeholder-key" };

export async function main() {
  return withSearchBackends(() => example(ENV));
}

if (process.argv[1] === import.meta.filename) await main();
