// What a tab that joins the shared change stream late is sent first (shared-stream.ts): one concern, pure. The leader
// keeps the project as the frames it delivered left it, and a joiner gets it as one `studio.snapshot` (with the change
// it includes as its id), then `studio.replayed` once the leader's own stream has said it: the same start a stream of
// its own would give it. Before the leader's snapshot came there is nothing to send; the joiner then reads it as it
// arrives.

import {
  applyStudioChangeFrame, EMPTY_STUDIO_PROJECT_STATE, parseStudioChangeFrame, STUDIO_CHANGE_SNAPSHOT, studioChangeSnapshot, type StudioProjectState,
  type StudioSseFrame
} from "@omega/studio-protocol/client";
import type { StreamCatchUp } from "../connection/shared-stream.js";

export const STUDIO_REPLAYED = "studio.replayed";

export function changesCatchUp(): StreamCatchUp {
  let state: StudioProjectState = EMPTY_STUDIO_PROJECT_STATE;
  let position: { readonly epoch: string; readonly seq: number } | undefined;
  let replayed = false;
  return {
    push(frame) {
      if (frame.event === STUDIO_REPLAYED) { replayed = true; return; }
      const change = parseStudioChangeFrame(frame);
      if (change === undefined) return;
      // A snapshot starts the project again: the leader reconnected, and what it held is replaced.
      if (change.kind === STUDIO_CHANGE_SNAPSHOT) replayed = false;
      state = applyStudioChangeFrame(state, change);
      position = { epoch: change.epoch, seq: change.seq };
    },
    frames() {
      if (position === undefined) return [];
      const id = `${position.epoch}:${position.seq}`;
      const snapshot: StudioSseFrame = { id, event: STUDIO_CHANGE_SNAPSHOT, data: JSON.stringify(studioChangeSnapshot(state, position.epoch, position.seq)) };
      if (!replayed) return [snapshot];
      const marker = { kind: STUDIO_REPLAYED, runId: null, threadId: null, lastEventId: id };
      return [snapshot, { id: undefined, event: STUDIO_REPLAYED, data: JSON.stringify(marker) }];
    }
  };
}
