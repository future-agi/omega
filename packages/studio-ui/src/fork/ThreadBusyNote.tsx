// A fork, replay or state edit refused 409 `thread_busy` (grade B S7): another run on the conversation holds it. One
// concern: the refusal in words ("Another run on this chat is waiting to start", or "... is running" while it executes),
// with Open run (the blocking run, on its conversation) and Stop it (cancels it, then the caller tries again). The
// thread and run ids are only on the clipboard, behind Copy reference (house style: no raw ids as content).

import { useState, type ReactElement } from "react";
import { StudioClientError } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";

/** Who holds the conversation, as the server's 409 `thread_busy` details name it. */
export interface ThreadBusy {
  readonly threadId: string;
  readonly runIds: readonly string[];
  /** Every blocking run waits to start (none executes yet). */
  readonly waiting: boolean;
}

/** The 409 `thread_busy` a fork or a state edit got, with the runs it names; undefined for any other error. */
export function threadBusyOf(error: unknown): ThreadBusy | undefined {
  if (!(error instanceof StudioClientError) || error.code !== "thread_busy") return undefined;
  const threadId = typeof error.details?.threadId === "string" ? error.details.threadId : undefined;
  const runIds = Array.isArray(error.details?.runIds) ? error.details.runIds.filter((id): id is string => typeof id === "string") : [];
  if (threadId === undefined || runIds.length === 0) return undefined;
  return { threadId, runIds, waiting: error.details?.busy === "waiting" };
}

/** The refusal's one line. */
export function threadBusyWords(busy: ThreadBusy): string {
  return busy.waiting ? "Another run on this chat is waiting to start." : "Another run on this chat is running.";
}

export interface ThreadBusyNoteProps {
  readonly busy: ThreadBusy;
  /** Opens the blocking run on its conversation. */
  readonly open: (runId: string, threadId: string) => void;
  /** The blocking runs were stopped: the caller clears the line (and asks again where it previews). */
  readonly stopped: () => void;
}

export function ThreadBusyNote({ busy, open, stopped }: ThreadBusyNoteProps): ReactElement {
  const { connection } = useConnection();
  const [stopping, setStopping] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const [copied, setCopied] = useState<string | undefined>();
  const stop = async () => {
    if (stopping) return;
    setStopping(true); setProblem(undefined);
    try {
      for (const runId of busy.runIds) await connection.call((api) => api.cancel(runId));
      stopped();
    } catch (error) {
      setProblem(`Could not stop it: ${error instanceof Error ? error.message : String(error)}`);
      setStopping(false);
    }
  };
  const copy = async () => {
    const text = [`Chat: ${busy.threadId}`, ...busy.runIds.map((runId) => `Run: ${runId}`)].join("\n");
    try { await navigator.clipboard.writeText(text); setCopied("Copied"); } catch { setCopied("Not allowed here"); }
  };
  return (
    <div className="fork-refusal thread-busy" role="alert" data-testid="thread-busy" data-busy={busy.waiting ? "waiting" : "running"}>
      <p className="thread-busy-line">{threadBusyWords(busy)}</p>
      <div className="fork-actions">
        <button type="button" className="button" data-variant="secondary" data-testid="thread-busy-open"
          onClick={() => open(busy.runIds[0]!, busy.threadId)}>Open run</button>
        <button type="button" className="button" data-variant="secondary" aria-busy={stopping} disabled={stopping} data-testid="thread-busy-stop"
          onClick={() => { void stop(); }}>{stopping ? "Stopping…" : "Stop it"}</button>
        <button type="button" className="text-button" data-testid="thread-busy-copy" onClick={() => { void copy(); }}>{copied ?? "Copy reference"}</button>
      </div>
      {problem !== undefined && <p className="form-problem">{problem}</p>}
    </div>
  );
}
