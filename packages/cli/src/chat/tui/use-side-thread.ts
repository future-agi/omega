import { type RefObject, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { SideThreads, SideTurn } from "./side-thread.js";
import type { ChatTuiController } from "./types.js";

/** From this many columns on the panel stands beside the chat, below that in the place of the message box. */
const DOCKS_FROM = 110;
const DOCK_MOST = 54;
const DOCK_PART = 0.42;

/** The columns that the panel takes from the chat; 0 where it does not stand beside it. */
export const sideThreadDock = (columns: number): number =>
  columns < DOCKS_FROM ? 0 : Math.min(DOCK_MOST, Math.floor(columns * DOCK_PART));

const NO_TURNS: readonly SideTurn[] = [];
const NEVER = (): (() => void) => () => {};

export interface UsedSideThread {
  readonly isOpen: boolean;
  readonly turns: readonly SideTurn[];
  /** For the bottom row, while the panel is closed. */
  readonly badge: string | undefined;
  readonly draft: string;
  readonly keepDraft: (words: string) => void;
  /** Asks, or with "" only opens. What draws and keeps the thread is loaded by the first question: false when that did not come. */
  readonly begin: (question: string) => Promise<boolean>;
  readonly ask: (question: string) => void;
  readonly close: () => void;
  /** Whether a report of the mouse was for the panel, which puts this there. */
  readonly mouse: RefObject<((report: string) => boolean) | null>;
}

/**
 * The questions beside a chat (side-thread.ts). `chat` is the id of its session, `unnamed` what it is called until that has one, and `load`
 * brings the panel.
 */
export function useSideThread({
  controller,
  chat,
  unnamed,
  load,
}: {
  readonly controller: Pick<ChatTuiController, "askBeside">;
  readonly chat: string;
  readonly unnamed: string;
  readonly load: () => Promise<void>;
}): UsedSideThread {
  const [threads, setThreads] = useState<SideThreads | undefined>(undefined);
  const [now, kept] = [useRef({ controller, chat }), useRef(threads)];
  const mouse = useRef<((report: string) => boolean) | null>(null);
  if (now.current.chat === unnamed && chat !== unnamed) threads?.rename(unnamed, chat);
  now.current = { controller, chat };
  const thread = useSyncExternalStore(threads?.subscribe ?? NEVER, () => threads?.of(chat));
  useEffect(() => () => kept.current?.end(), []);
  return {
    isOpen: thread?.isOpen === true,
    turns: thread?.turns ?? NO_TURNS,
    badge: threads?.badge(chat),
    draft: threads?.draftOf(chat) ?? "",
    keepDraft: (words) => threads?.keepDraft(chat, words),
    ask: (question) => threads?.ask(chat, question),
    close: () => threads?.close(chat),
    begin: async (question) => {
      const parts = await Promise.all([import("./side-thread.js"), load()]).catch(() => undefined);
      if (parts === undefined) return false;
      kept.current ??= new parts[0].SideThreads((...asked) =>
        now.current.controller.askBeside!(...asked),
      );
      setThreads(kept.current);
      const here = now.current.chat;
      if (question !== "") kept.current.ask(here, question);
      kept.current.open(here);
      return true;
    },
    mouse,
  };
}
