// The run-request body limit for the serve's own channel clients: one concern.
//
// A channel message may carry inline media (sent as base64 content parts), and Studio reads a run request with a
// 200,000-byte limit. The serve's channel mounts reach Studio on its private loopback port, so a run
// they create carries a trusted header and is read with this larger limit. The front removes the header from every outside
// request, so a request from outside keeps the 200,000-byte limit.

import { STUDIO_TRUSTED_RUN_BODY_HEADER } from "@omega/studio";

/**
 * 16 MiB: the whole run request of one channel message, its media as base64 (x 4/3) and the JSON around it, so about
 * 12 MiB of media in all. A channel's media caps must keep a message's media under this limit.
 */
export const CHANNEL_RUN_BODY_BYTES = 16 * 1024 * 1024;

const RUN_CREATE = new Set(["createRun", "createThreadRun", "createRunStream", "createThreadRunStream"]);

/** Marks a run-create request of a channel client (and removes the header from any other), as it is sent to Studio. */
export function markChannelRunBody(headers: Headers, operationId: string): void {
  headers.delete(STUDIO_TRUSTED_RUN_BODY_HEADER);
  if (RUN_CREATE.has(operationId)) headers.set(STUDIO_TRUSTED_RUN_BODY_HEADER, "1");
}
