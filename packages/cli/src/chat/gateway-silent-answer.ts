/**
 * An answer of the Future AGI gateway that began and then went silent is asked for once: the gateway may already have
 * charged for it. An answer of which no byte came is still asked for again.
 */
import { isModelStreamStalledError, markModelTransportFinal } from "@omega/core";

/**
 * `inner`, whose begun answers are not asked for again when they go silent. Core's guard for silent answers cancels the
 * body with the error the call then fails with; marked final here, below every retry, that error is sent again by none.
 */
export function silentAnswerAskedOnce(inner: typeof fetch): typeof fetch {
  return async (input, init) => {
    const response = await inner(input, init);
    if (!response.ok || response.body === null) return response;
    const reader = response.body.getReader();
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const next = await reader.read();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
        async cancel(reason) {
          if (isModelStreamStalledError(reason) && reason.phase === "idle")
            markModelTransportFinal(reason);
          await reader.cancel(reason);
        },
      },
      { highWaterMark: 0 },
    );
    const { status, statusText, headers } = response;
    return new Response(body, { status, statusText, headers });
  };
}
