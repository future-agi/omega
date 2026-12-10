// What a steer to an asked run answered, kept by run id so the row shows it in Chat and in the run story, also once the row
// turns answered (AskSteerAction.tsx, AskSteerBox.tsx).

import type { StudioClient } from "@omega/studio-protocol/client";

type StudioRunSteerResult = Awaited<ReturnType<StudioClient["steer"]>>;

const receipts = new Map<string, StudioRunSteerResult>();
const listeners = new Set<() => void>();

export function noteSteerReceipt(runId: string, result: StudioRunSteerResult): void {
  receipts.set(runId, result);
  for (const listener of listeners) listener();
}
export const steerReceipt = (runId: string): StudioRunSteerResult | undefined => receipts.get(runId);
export function subscribeSteerReceipts(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
