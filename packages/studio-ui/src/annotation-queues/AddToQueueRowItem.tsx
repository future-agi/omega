// The Runs row's ⋯ menu item that adds one run to a review queue: it opens the Add to review queue chooser for that run.
// Small on purpose: it imports no queue page, so the menu that holds it stays light (the chooser loads when it opens).
import type { ReactElement } from "react";
import { openStudioDrawer } from "../interrupts/drawer-events.js";

export const ADD_TO_QUEUE_LABEL = "Add to review queue…";

export function AddToQueueRowItem(props: {
  readonly runId: string;
  /** The run's own thread (null: it has none). */
  readonly threadId?: string | null | undefined;
  /** Called first, so the menu can close itself. */
  readonly onSelect?: () => void;
}): ReactElement {
  const { runId } = props;
  const threadId = Object.hasOwn(props, "threadId") ? props.threadId ?? null : null;
  const onSelect = Object.hasOwn(props, "onSelect") ? props.onSelect : undefined;
  return <button type="button" role="menuitem" className="runs-actions-item" data-testid="run-add-to-queue" data-run-id={runId}
    onClick={() => { onSelect?.(); openStudioDrawer("add-to-queue", undefined, runId, threadId); }}>{ADD_TO_QUEUE_LABEL}</button>;
}
