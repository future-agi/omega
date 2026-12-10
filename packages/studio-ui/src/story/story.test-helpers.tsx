// Shared fixtures for the gone-run and repeated-turn story tests (not a test file itself): runs with an input step, and
// a mount of StoryColumn. The tests mock the story's collaborators themselves (vi.mock is hoisted per file).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { StudioInterrupt, StudioRunView } from "@omega/studio-protocol/client";
import type { StoryColumnProps } from "./StoryColumn.js";
import type { ConversationRunRecord } from "./useConversation.js";

export const at = "2026-11-16T00:00:00Z";
const view = (id: string, input: unknown): StudioRunView => ({ id, workflowId: "agent", traceId: "", status: "succeeded", createdAt: at, updatedAt: at, startedAt: at, endedAt: at,
  output: "Done", supersteps: 1, steps: [{ kind: "input", nodeId: "input", input, output: input } as never], checkpoints: [], threadId: "thread_1", entryId: "support" });
export const record = (id: string, input: unknown, decisions: readonly StudioInterrupt[] = []): ConversationRunRecord =>
  ({ runId: id, status: "succeeded", view: view(id, input), totals: undefined, decisions, live: undefined });

const noop = () => undefined;
export const storyProps = (runId: string, more: Partial<StoryColumnProps> = {}): StoryColumnProps => ({
  entryId: "support", agent: "Support", purpose: undefined, graph: undefined, schema: null, threadId: "thread_1",
  route: { kind: "thread", threadId: "thread_1", runId, xray: 0 }, live: undefined, canRun: true, canRetry: true, busy: false, problem: undefined,
  onSend: noop, onCancel: noop, onContinue: noop, onShowRun: noop, onSelectNode: noop, onWhy: noop, onRunChanged: noop, ...more
});

let root: Root | undefined;
let host: HTMLElement | undefined;
export async function show(props: StoryColumnProps): Promise<HTMLElement> {
  const { StoryColumn } = await import("./StoryColumn.js");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(<StoryColumn {...props} />));
  return host;
}
export function unmountStory(): void {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
}
