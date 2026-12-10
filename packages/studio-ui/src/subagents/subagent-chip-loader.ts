// The turn's subagent chip and its companion views are read from their own chunk (app/lazy-chunk.ts).

import type { ComponentType, ReactElement } from "react";
import { importChunk, lazyChunk } from "../app/lazy-chunk.js";
import type { ChatSubagentsProps, SubagentChipProps, SubagentSpawnAskProps, SubagentsRunningReaderProps } from "./subagent-chip.js";
import type { SpawnDecidedProps } from "./spawn-decided.js";

// One import is shared by every view below; a retry after a failure starts a fresh one.
let shared: Promise<typeof import("./subagent-chip.js")> | undefined;
const chunk = (retry: boolean) => {
  if (retry || shared === undefined) shared = importChunk(retry, "subagent-chip", () => import("./subagent-chip.js"));
  return shared;
};

// Chat's ask for a spawn (chat/ChatAsk.tsx), from the same chunk. While it loads, or if it fails
// to load, show the plain card.
const cardOnly = ({ card }: SubagentSpawnAskProps): ReactElement => card;
export const SubagentSpawnAsk = lazyChunk<SubagentSpawnAskProps>((retry) => chunk(retry).then((module) => {
  try { return module.SubagentSpawnAsk ?? cardOnly; } catch { return cardOnly; }
}), { label: "", Shell: cardOnly });

const nothing = (): null => null;
/** A component of the chunk that shows nothing while the chunk is loading or if the view is unavailable. */
function fromChunk<P extends object>(pick: (module: Awaited<ReturnType<typeof chunk>>) => ComponentType<P> | undefined): (props: P) => ReactElement | null {
  return lazyChunk<P>((retry) => chunk(retry).then((module) => pick(module) ?? nothing));
}

export const SubagentChip = fromChunk<SubagentChipProps>((module) => module.SubagentChip);

export const SubagentSpawnDecided = fromChunk<SpawnDecidedProps>((module) => module.SpawnDecided);

// The running count behind the ⋯ menus' "Subagents · 1 running". Without it the item reads "Subagents".
export const SubagentsRunningReader = fromChunk<SubagentsRunningReaderProps>((module) => module.SubagentsRunningReader);

// Chat's turn panel follows a newer turn's spawn and handles Alt+S from the same chunk.
export const ChatSubagents = fromChunk<ChatSubagentsProps>((module) => module.ChatSubagents);
