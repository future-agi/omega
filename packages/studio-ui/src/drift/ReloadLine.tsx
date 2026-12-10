// What a file reload did, said once in the conversation (STUDIO-10X §6.4 "Reloading"): a quiet line in the story's
// flow, "Code reloaded" (or which agents did not load), for four seconds, then gone. It is drawn in the story's last
// line, a slot held open after the newest turn (StoryColumn's `story-end`, which is also the live region that reads it
// out), so it covers nothing (§6.3: nothing overlays the story, the header or the composer) and, coming or going, moves
// no text under a reader's eye. Only a reload this view saw happen is said: a notice from before the conversation
// opened (another agent's page, Home) is old news and stays unsaid.

import { useEffect, useRef, useState, type ReactElement } from "react";
import { useDevState } from "./DevEvents.js";
import "./drift.css";

export const RELOAD_LINE_MS = 4_000;

export function ReloadLine(): ReactElement | null {
  const { notice } = useDevState();
  const before = useRef(notice?.id);
  const [shown, setShown] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (notice === undefined || notice.id === before.current) return;
    setShown(notice.id);
    const timer = setTimeout(() => setShown(undefined), RELOAD_LINE_MS);
    return () => clearTimeout(timer);
  }, [notice]);
  if (notice === undefined || shown !== notice.id) return null;
  return <p className="quiet reload-line" data-testid="reload-line" title={notice.text}>{notice.text}</p>;
}
