// Replay the recorded Petstore run (recorded/petstore.json) through the real OpenAPI tool code, with
// no server. It prints what the live run printed; petstore.test.ts checks that it does.
import { main } from "./petstore.ts";
import { readRecording, replayFetch } from "./recording.ts";

export async function replay() {
  const recording = readRecording();
  const { fetchImpl, unused } = replayFetch(recording);
  const run = await main(recording.server, fetchImpl);
  if (unused() !== 0) throw new Error(`replay: ${unused()} recorded requests were never sent`);
  return { recording, run };
}

if (process.argv[1] === import.meta.filename) await replay();
