// What a file reload did, said once in the conversation (STUDIO-10X §6.4 "Reloading"): a quiet line in the story's
// flow, "Code reloaded" (or which agents did not load), for four seconds, then gone. It is drawn in the story's last
// line, a slot held open after the newest turn (StoryColumn's `story-end`, which is also the live region that reads it
// out), so it covers nothing (§6.3: nothing overlays the story, the header or the composer) and, coming or going, moves
// no text under a reader's eye. Only a reload this view saw happen is said: a notice from before the conversation
// opened (another agent's page, Home) is old news and stays unsaid. While runs that were going when a file changed still hold
// the reload up, the same place says what comes of them (WaitLine, also in Chat): in how many seconds they are stopped, with a
// button that lets them finish, or that the change and every new message wait for them.

import { StudioClientError } from "@omega/studio-protocol/client";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { useDevState } from "./DevEvents.js";
import { changeWaitsWords } from "./dev-state.js";
import "./drift.css";

export const RELOAD_LINE_MS = 4_000;

/** The seconds until `until` on this page's clock, told anew each second; undefined once it is past, or with none. */
function useSecondsLeft(until: number | undefined): number | undefined {
  const [, tick] = useState(0);
  const left = until === undefined ? undefined : Math.ceil((until - Date.now()) / 1_000);
  const going = left !== undefined && left > 0;
  useEffect(() => {
    if (!going) return;
    const timer = setInterval(() => tick((count) => count + 1), 1_000);
    return () => clearInterval(timer);
  }, [going, until]);
  return going ? left : undefined;
}

/** What comes of the runs that were going when a file changed; nothing where none was, and once the new code loads. */
export function WaitLine(): ReactElement | null {
  const { waits } = useDevState();
  const left = useSecondsLeft(waits?.until);
  const connection = useOptionalConnection()?.connection;
  const [pressed, setPressed] = useState<object | undefined>();
  const [refused, setRefused] = useState<object | undefined>();
  // A screen reader hears the sentence once, not each second of it.
  const said = useRef<{ readonly of: object | undefined; readonly seconds: number | undefined }>({ of: undefined, seconds: undefined });
  if (waits !== undefined && said.current.of !== waits) said.current = { of: waits, seconds: left };
  if (waits === undefined || (waits.until !== undefined && left === undefined)) return null;
  const changed = waits.files.length === 0 ? "" : `Changed: ${waits.files.join(", ")}`;
  if (waits.until === undefined) return <p className="quiet reload-line reload-wait" data-testid="reload-wait" title={changed}>{changeWaitsWords(waits.runs)}</p>;
  const words = (seconds: number | undefined) => `Your code changed. ${waits.runs === 1 ? "The run that is going" : "Runs that are going"} will be stopped in ${seconds} s; finished steps are kept.`;
  return <p className="quiet reload-line reload-wait" data-testid="reload-wait" title={`${changed}${changed === "" ? "" : ". "}omega dev --reload defer lets runs finish first.`}>
    <span className="sr-only">{words(said.current.seconds)}</span><span aria-hidden="true">{words(left)}</span>
    {/* Without a press everything goes as it said. After one the server sends the change again, without a limit: the words above follow. */}
    {connection !== undefined && <>{" "}<button type="button" className="link-button" data-testid="reload-let-finish" disabled={pressed === waits} title={changeWaitsWords(waits.runs)}
      onClick={() => {
        setPressed(waits); setRefused(undefined);
        // No run is left to be stopped (409): the new code loads already.
        connection.call((api) => api.letRunsFinish()).catch((error: unknown) => { setPressed(undefined); if (!(error instanceof StudioClientError && error.status === 409)) setRefused(waits); });
      }}>{waits.runs === 1 ? "Let it finish" : "Let them finish"}</button></>}
    {refused === waits && <span role="alert"> Studio could not ask for that. Try again.</span>}
  </p>;
}

export function ReloadLine(): ReactElement | null {
  const { notice, waits } = useDevState();
  const before = useRef(notice?.id);
  const [shown, setShown] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (notice === undefined || notice.id === before.current) return;
    setShown(notice.id);
    const timer = setTimeout(() => setShown(undefined), RELOAD_LINE_MS);
    return () => clearTimeout(timer);
  }, [notice]);
  if (waits !== undefined) return <WaitLine />;
  if (notice === undefined || shown !== notice.id) return null;
  return <p className="quiet reload-line" data-testid="reload-line" title={notice.text}>{notice.text}</p>;
}
