// Run search.ts against the real service and save the run to recorded/<provider>.json.
//
//   node --import tsx examples/docs/integrations/tools/it2/web-search/live/record.ts duckduckgo
//   SEARXNG_URL=http://127.0.0.1:61080 SEARXNG_IMAGE=searxng/searxng:<tag> \
//     node --import tsx examples/docs/integrations/tools/it2/web-search/live/record.ts searxng
//
// This makes real network calls, so run it without the docs preload (whose guard blocks them).
// The replay check in search.test.ts then proves the page shows what this live run printed.
import { writeFileSync } from "node:fs";
import path from "node:path";
import { RECORDED_DIR, recordingFetch, type RecordedExchange, type Recording } from "./recording.ts";
import { main } from "./search.ts";

export function liveEnv(provider: string, searxngUrl = process.env["SEARXNG_URL"]): Record<string, string> {
  if (provider === "duckduckgo") return {};
  if (provider === "searxng") {
    if (!searxngUrl) throw new Error("set SEARXNG_URL to your SearXNG server");
    return { OMEGA_SEARCH_PROVIDER: "searxng", SEARXNG_URL: searxngUrl };
  }
  throw new Error("usage: record.ts duckduckgo|searxng");
}

export async function record(provider: string, env: Record<string, string>, file: string, server?: string): Promise<Recording> {
  const exchanges: RecordedExchange[] = [];
  const { lines } = await main(env, recordingFetch(exchanges));
  const recording: Recording = {
    provider,
    recordedOn: new Date().toISOString().slice(0, 10),
    ...(server ? { server } : {}),
    env,
    exchanges,
    printed: lines
  };
  writeFileSync(file, `${JSON.stringify(recording, null, 1)}\n`);
  return recording;
}

if (process.argv[1] === import.meta.filename) {
  const provider = process.argv[2] ?? "";
  const file = path.join(RECORDED_DIR, `${provider}.json`);
  const server = provider === "searxng" ? process.env["SEARXNG_IMAGE"] : undefined;
  const recording = await record(provider, liveEnv(provider), file, server);
  console.log(`recorded ${recording.exchanges.length} exchanges to ${path.relative(process.cwd(), file)}`);
}
