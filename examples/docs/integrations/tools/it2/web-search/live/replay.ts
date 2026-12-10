// Replay a recorded live search (recorded/<provider>.json) through the real provider code, with no
// network. It prints exactly what the live run printed; search.test.ts checks that it does.
import { readRecording, replayFetch } from "./recording.ts";
import { main } from "./search.ts";

export async function replay(provider: string) {
  const recording = readRecording(provider);
  const { fetchImpl, unused } = replayFetch(recording);
  const run = await main({ ...recording.env }, fetchImpl);
  if (unused() !== 0) throw new Error(`replay: ${unused()} recorded requests were never made`);
  return { recording, run };
}

if (process.argv[1] === import.meta.filename) await replay(process.argv[2] ?? "duckduckgo");
