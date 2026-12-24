/**
 * An answer of the Future AGI gateway that went silent after a part of it had come is asked for once: the gateway may
 * already have charged for the part. An answer of which nothing had come is still asked for again.
 */
import { isModelStreamStalledError, markModelTransportFinal } from "@omega/core";
import { createAnswerPartReader } from "./answer-part.js";

/**
 * `inner`, whose answers are not asked for again when they go silent after a part of them came. Core's guard for silent
 * answers cancels the body with the error the call then fails with; marked final here, below every retry, that error is
 * sent again by none.
 */
export function silentAnswerAskedOnce(inner: typeof fetch): typeof fetch {
  return async (input, init) => {
    const response = await inner(input, init);
    if (!response.ok || response.body === null) return response;
    const reader = response.body.getReader();
    const came = createAnswerPartReader();
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const next = await reader.read();
          if (next.done) return controller.close();
          came.read(next.value);
          controller.enqueue(next.value);
        },
        async cancel(reason) {
          if (isModelStreamStalledError(reason) && reason.phase === "idle" && came.hasPart())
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
