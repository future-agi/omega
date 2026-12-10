// The entry kinds `omega dev` knows (seam): one registration line per kind. A kind recognises a module
// export by its shape and turns it into an entry body; a later wave adds its kind here and nothing else.

import { omegaAgentEntryKind } from "@omega/studio-adapter-omega-agents";
import { bridgeEntryKind } from "@omega/studio-adapter-bridge";
import { chatAgentEntryKind } from "../chat/agent-kind.js";
import { teamEntryKind } from "./kinds/team.js";
import { treeEntryKind } from "../tree/kind.js";
import { societyEntryKind } from "../society/kind.js";
import { workflowEntryKind } from "./kinds/workflow.js";
import { withBridgeStore } from "../memory/bridge-store.js";
import type { StudioEntryKind } from "./kinds/kind.js";

export type { StudioEntryKind, StudioEntryKindContext } from "./kinds/kind.js";

/** The adapter's bridge kind, plus the read-only entry Store a LangGraph entry's Memory drawer reads (memory/bridge-store.ts). */
const studioBridgeEntryKind: StudioEntryKind = {
  kind: bridgeEntryKind.kind,
  matches: bridgeEntryKind.matches,
  load: (value) => withBridgeStore(value, bridgeEntryKind.load(value))
};

export const STUDIO_ENTRY_KINDS: readonly StudioEntryKind[] = [
  workflowEntryKind,
  teamEntryKind,
  treeEntryKind,
  societyEntryKind,
  chatAgentEntryKind,
  omegaAgentEntryKind,
  studioBridgeEntryKind
];

export function studioEntryKind(kind: string): StudioEntryKind | undefined {
  return STUDIO_ENTRY_KINDS.find((item) => item.kind === kind);
}

/** The kind whose shape an export has, for messages that say what an export actually is. */
export function recognisedEntryKind(value: unknown): string | undefined {
  return STUDIO_ENTRY_KINDS.find((item) => item.matches(value))?.kind;
}
