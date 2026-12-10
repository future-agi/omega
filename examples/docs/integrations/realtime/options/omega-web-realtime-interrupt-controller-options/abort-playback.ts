// Stop the browser's playback of an answer when the visitor talks over it.
import { createOmegaWebRealtimeInterruptController } from "@omega/realtime-web-provider";

export function speakerController(playback: AbortController, log: string[]) {
  return createOmegaWebRealtimeInterruptController({
    id: "speaker",
    peer: { identity: "visitor-7" },
    abortController: playback, // (1)
    metadata: { output: "speaker" },
    interrupt: ({ options }) => { // (2)
      log.push(`aborted: ${playback.signal.aborted}; reason: ${options.reason}`);
    }
  });
}
