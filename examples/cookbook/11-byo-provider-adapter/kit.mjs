/**
 * Kit module for cookbook 11: certifies the in-house adapter against whatever service INHOUSE_BASE_URL
 * points at. `omega model kit` (and the adapter package's own omega-model-provider-kit bin) imports
 * this file and calls its default export with `{ args, cwd, env }`.
 *
 *     INHOUSE_BASE_URL=http://127.0.0.1:8787/v1 INHOUSE_API_KEY=sk-inhouse-local-demo \
 *       node packages/cli/dist/index.js model kit examples/cookbook/11-byo-provider-adapter/kit.mjs
 */
import { createInHouseProvider } from "./index.mjs";

// Return kit options, not a finished result: the CLI then builds the provider and runs the smoke itself.
// `env` is the process environment (`omega model kit --env-file` adds a .env file's values); `args` is the
// command line after `kit`.
export default function inHouseProviderKit({ args, env }) {
  const baseUrl = env.INHOUSE_BASE_URL;
  const apiKey = env.INHOUSE_API_KEY;
  if (!baseUrl || !apiKey) {
    throw new Error("Set INHOUSE_BASE_URL and INHOUSE_API_KEY to the service you want to certify.");
  }
  return {
    provider: createInHouseProvider({ baseUrl, apiKey, model: env.INHOUSE_MODEL || "support-7b" }),
    // `live` is a claim the kit records and trusts. Set INHOUSE_LIVE=1 only when INHOUSE_BASE_URL is the real service.
    live: env.INHOUSE_LIVE === "1",
    // `omega model kit` does not read --require-live itself; the module decides what the flag means.
    requireLive: args.includes("--require-live"),
    requiredModalities: ["text"],
    redactionSecrets: [apiKey]
  };
}
