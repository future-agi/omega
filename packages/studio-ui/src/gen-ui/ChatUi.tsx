// Generative UI in a bridge entry's Chat: the run's UI messages (its state's `ui` key, and while the run answers its
// `ui` stream) drawn in sandboxed frames beneath the chat message each names. The pieces BridgeChatScreen puts together.

import { useEffect, useRef, type ReactElement } from "react";
import type { StudioModeFrame, StudioRunView } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { GenUiFrame } from "./GenUiFrame.js";
import { loadUiBundle } from "./load.js";
import type { StudioEntryUi, StudioUiMessage } from "./protocol.js";
import { isRecord } from "../util/shared-guards.js";

const ownUi = (value: unknown): readonly unknown[] | undefined =>
  isRecord(value) && Object.hasOwn(value, "ui") && Array.isArray(value.ui) ? value.ui as readonly unknown[] : undefined;

/** A bridge run's `ui` state key, from what its read holds: its output (the final values), else the newest checkpoint's values. */
export function bridgeRunUi(view: StudioRunView | undefined): readonly unknown[] | undefined {
  if (view === undefined) return undefined;
  const output = ownUi(view.output);
  if (output !== undefined) return output;
  for (const checkpoint of [...view.checkpoints].reverse()) {
    const values = isRecord(checkpoint.state) && Object.hasOwn(checkpoint.state, "values") ? ownUi(checkpoint.state.values) : undefined;
    if (values !== undefined) return values;
  }
  return undefined;
}

/** A chat message's UI messages, in order, each in its own frame (or placeholder). */
export function ChatUiMessages({ entryId, items, ui }: {
  readonly entryId: string; readonly items: readonly StudioUiMessage[] | undefined; readonly ui: StudioEntryUi | undefined;
}): ReactElement | null {
  if (items === undefined || items.length === 0 || ui === undefined) return null;
  return <LoadedUiMessages entryId={entryId} items={items} ui={ui} />;
}

function LoadedUiMessages({ entryId, items, ui }: {
  readonly entryId: string; readonly items: readonly StudioUiMessage[]; readonly ui: StudioEntryUi;
}): ReactElement {
  const { connection } = useConnection();
  const loadBundle = (entry: string, file: string) => loadUiBundle(connection, entry, file);
  return (
    <div className="gen-ui-list" data-testid="chat-ui">
      {items.map((item) => <GenUiFrame key={item.id} entryId={entryId} id={item.id} name={item.name} props={item.props} ui={ui} loadBundle={loadBundle} />)}
    </div>
  );
}

/**
 * Reads `runId`'s `ui` stream from its start while mounted and hands each frame up in order; renders nothing. A dropped
 * stream resumes after the last frame it got.
 */
export function UiFrameStream({ runId, onFrame }: { readonly runId: string; readonly onFrame: (runId: string, frame: StudioModeFrame) => void }): null {
  const { connection, epoch, gate } = useConnection();
  const ready = gate.kind === "ready";
  const latest = useRef(onFrame); latest.current = onFrame;
  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    const stream = connection.api.streamRunModes(runId, ["ui"], {
      lastEventId: "0",
      signal: controller.signal,
      onFrame: (frame) => {
        if (frame.event !== "ui") return;
        let parsed: StudioModeFrame;
        try { parsed = JSON.parse(frame.data) as StudioModeFrame; } catch { return; }
        if (!controller.signal.aborted) latest.current(runId, parsed);
      },
      onReconnect: (_attempt, error) => { if (error !== undefined) connection.report(error); }
    });
    stream.done.catch(() => undefined);
    return () => controller.abort();
  }, [connection, runId, epoch, ready]);
  return null;
}
