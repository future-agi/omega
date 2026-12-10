import type { ContentPart } from "@omega/core";
import { CHANNEL_RUN_BODY_BYTES } from "../serve/mounts/channel-run-body.js";

/**
 * The most bytes of an encoded run request the serve's Studio reads from a channel mount: the channel run-body limit (16 MiB). A
 * message with files is checked against it before the run attempt is committed, so a request that cannot fit is refused with the
 * fixed reply instead of being committed and then dead-lettered. One constant for every channel that carries media.
 */
export const MEDIA_RUN_BODY_BYTES = CHANNEL_RUN_BODY_BYTES;
/** Room for the fields around the input in the run request: the entry id, the admission stamp, the options and the JSON syntax. */
const ENVELOPE_BYTES = 1024;

/** Whether the run request for `input` would fit in `MEDIA_RUN_BODY_BYTES` once encoded as JSON (counted in UTF-8 bytes). */
export function runBodyFits(input: string | readonly ContentPart[]): boolean {
  return Buffer.byteLength(JSON.stringify(input), "utf8") + ENVELOPE_BYTES <= MEDIA_RUN_BODY_BYTES;
}
