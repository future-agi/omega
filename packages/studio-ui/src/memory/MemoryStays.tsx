// What a delete leaves: an agent's memory belongs to the agent, not to a chat or a run. A question that deletes one of them says
// so when something was saved, and opens it in place: once the last run is gone, no page leads to it any more. Where the runs do
// not tell (made by code that is loaded no more, or more than are asked) it says so of anything that was saved.
import { useEffect, useRef, useState, type ReactElement } from "react";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { memoryDrawer } from "./memory-menu.js";

/** So many runs are asked at most, one after the other, until one has a memory to show. */
const ASKED = 10;

export function MemoryStays({
  runIds,
  agent = "the agent",
}: {
  /** Runs of one agent, one of each chat: a run shows the memories of its own chat. None: nothing is said. */
  readonly runIds: readonly string[];
  /** Its name, where the question is about more than one agent. */
  readonly agent?: string;
}): ReactElement | null {
  const connection = useOptionalConnection()?.connection;
  const asked = runIds.slice(0, ASKED).join("\n");
  const more = runIds.length > ASKED;
  const [found, setFound] = useState<{ readonly asked: string; readonly runId?: string }>();
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const memories = useRef<HTMLDivElement>(null);
  const opened = useRef(false);
  // Read again when the drawer closes: the person may have deleted what was in it.
  useEffect(() => {
    if (connection === undefined || asked === "" || open) return;
    let live = true;
    void (async () => {
      let unknown = more;
      for (const runId of asked.split("\n")) {
        const memory = await connection
          .call((api) => api.getRunMemory(runId))
          .catch(() => undefined);
        if (!live) return;
        // Nothing is known of a memory here, or it is a graph's own store: its items that belong to the chat are deleted with it.
        // Only of an answer that earlier code gave is it known that a memory may be there.
        if (
          memory?.available === false &&
          !memory.reason.startsWith("Your code was loaded again")
        ) {
          setFound(undefined);
          return;
        }
        if (memory?.available !== true) unknown = true;
        else if (memory.records.length > 0) {
          setFound({ asked, runId });
          return;
        }
      }
      setFound(unknown ? { asked } : undefined);
    })();
    return () => {
      live = false;
    };
  }, [connection, asked, more, open]);
  // The memories take the focus and give it back, so that Esc is theirs while they are open.
  useEffect(() => {
    if (open) memories.current?.focus();
    else if (opened.current) opener.current?.focus();
    opened.current = open;
  }, [open]);
  if (found === undefined || found.asked !== asked) return null;
  const { runId } = found;
  if (runId === undefined)
    return (
      <p className="sheet-text" data-testid="memory-stays">
        Anything {agent} saved to its memory stays.
      </p>
    );
  return (
    <>
      <p className="sheet-text" data-testid="memory-stays">
        What {agent} saved to its memory stays.{" "}
        <button
          ref={opener}
          type="button"
          className="link-button"
          data-testid="memory-stays-open"
          onClick={() => setOpen(true)}
        >
          See its memories
        </button>
      </p>
      {open && (
        // What is typed or clicked in the memories is not for the question around them. A drawer leaves Esc to a dialog, and
        // this one may stand on a dialog, so Esc is taken here.
        <div
          ref={memories}
          tabIndex={-1}
          style={{ position: "absolute", outline: "none" }}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing)
              return;
            event.preventDefault();
            setOpen(false);
          }}
        >
          <memoryDrawer.Drawer
            close={() => setOpen(false)}
            entryId=""
            runId={runId}
            run={undefined}
            threadId={undefined}
            focus={undefined}
          />
        </div>
      )}
    </>
  );
}
