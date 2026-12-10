// The provider defaults a turn's model calls applied, for the answer's meta line (DefaultsChip) and the graph bar's Tools
// chip: one concern, pure. The first agent step whose calls Core reported defaults for gives the row; the server tools
// are every one its calls carried.

import type { StudioAppliedDefaults, StudioModelCall, StudioNodeCall } from "@omega/studio-protocol/client";

export interface RunDefaults {
  /** The agent step whose calls applied them. */
  readonly nodeId: string;
  /** Its first call's defaults, with the server tools of all its calls. */
  readonly applied: StudioAppliedDefaults;
}

export function runDefaults(callsByNode: ReadonlyMap<string, readonly StudioNodeCall[]>): RunDefaults | undefined {
  for (const [nodeId, rows] of callsByNode) {
    const applied = rows.filter((row) => row.kind === "model").map((row) => (row.call as StudioModelCall).appliedDefaults)
      .filter((item): item is StudioAppliedDefaults => item !== undefined);
    if (applied.length === 0) continue;
    return { nodeId, applied: { ...applied[0]!, serverTools: [...new Set(applied.flatMap((item) => item.serverTools))] } };
  }
  return undefined;
}

/**
 * The reasoning summaries a turn's model calls returned, for the reply's "Reasoning summary" in Chat: the text the Calls
 * list shows for each call (masked by Studio before it keeps them), one paragraph per call. Undefined
 * when no call returned one.
 */
export function runReasoningSummary(callsByNode: ReadonlyMap<string, readonly StudioNodeCall[]>): string | undefined {
  const texts = [...callsByNode.values()].flatMap((rows) => rows.filter((row) => row.kind === "model")
    .map((row) => (row.call as StudioModelCall).content?.reasoningSummary ?? "").filter((text) => text !== ""));
  return texts.length === 0 ? undefined : texts.join("\n\n");
}
