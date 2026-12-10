// Stop collecting a stream part-way: pass an AbortSignal, and collectModelStream stops at the next
// event after it fires. onEvent sees every event up to that point.
import { collectModelStream, type ModelStreamEvent } from "@omega/core";

export async function main(events: AsyncIterable<ModelStreamEvent>, maxDeltas: number) {
  const controller = new AbortController();
  const seen: string[] = [];
  try {
    await collectModelStream(events, {
      signal: controller.signal, // (1)
      onEvent: (event) => { // (2)
        seen.push(event.kind);
        const deltas = seen.filter((kind) => kind === "model.stream.delta").length;
        if (deltas >= maxDeltas) controller.abort(new Error("enough text"));
      }
    });
    return { seen, stopped: null };
  } catch (error) {
    return { seen, stopped: (error as Error).message };
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main((async function* () {})(), 1));
