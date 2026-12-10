// "Edit" on a person's earlier message: opens the text in place; "Send edited" writes the message again (same id, edited
// content) into the thread's state at the checkpoint where it is the last message (chat/bridge-edit.ts), then continues the
// new paused run, and the route follows it. The run it came from is not touched. A refusal is in words, as an alert.

import { useEffect, useRef, useState, type ReactElement } from "react";
import { useConnection } from "../connection/ConnectionProvider.js";
import { editedStateRequest, editRefusal, type EditPoint } from "./bridge-edit.js";
import { deploymentStopView, subscribeDeploymentStop } from "../deployment/stop-state.js";

export function EditMessage({ threadId, point, text, label, onStarted, busy, setBusy }: {
  readonly threadId: string; readonly point: EditPoint; readonly text: string;
  /** Names the message for a screen reader: every message has the same visible words. */
  readonly label: string;
  readonly onStarted: (run: { readonly id: string; readonly threadId?: string | null }) => void;
  /** One fork starts at a time on the screen (shared with "Rerun from here"). */
  readonly busy: boolean; readonly setBusy: (busy: boolean) => void;
}): ReactElement {
  const { connection } = useConnection();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(text);
  const [starting, setStarting] = useState(false);
  const [refusal, setRefusal] = useState<string | undefined>();
  // A refused edit is superseded by a confirmed resume.
  useEffect(() => {
    let mode = deploymentStopView().mode;
    return subscribeDeploymentStop(() => {
      const next = deploymentStopView().mode;
      if (next === "running" && mode !== next) setRefusal(undefined);
      mode = next;
    });
  }, []);
  // An edit that settles after this message's action is gone (the person moved on) says nothing here.
  // Set again on mount: StrictMode runs an effect's cleanup and then the effect once more.
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // Focus goes into the text when Edit opens and back to the Edit button when Cancel closes it (not on first render).
  const field = useRef<HTMLTextAreaElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const moveFocus = useRef(false);
  useEffect(() => {
    if (!moveFocus.current) return;
    (open ? field.current : editButton.current)?.focus();
  }, [open]);
  const send = () => {
    if (starting || busy || draft.trim() === "") return;
    setStarting(true);
    setBusy(true);
    setRefusal(undefined);
    // The write makes a new paused run on the thread; Continue then runs it on from the edited point. A Continue that is
    // refused still leaves that run, so it opens anyway (its page offers Continue).
    connection.call(async (api) => {
      const written = await api.updateThreadState(threadId, editedStateRequest(point, draft));
      await api.continueRun(written.run.id, {}, { background: true }).catch(() => undefined);
      return written.run;
    }).then(
      (run) => { setBusy(false); if (alive.current) onStarted(run); },
      (error: unknown) => { setBusy(false); if (!alive.current) return; setStarting(false); setRefusal(editRefusal(error, connection.info)); }
    );
  };
  if (!open) {
    return (
      <div className="chat-rerun">
        <button type="button" className="link-button" aria-label={`Edit: ${label}`} ref={editButton} onClick={() => { setDraft(text); moveFocus.current = true; setOpen(true); }} data-testid="chat-edit"
          title="Opens this message to change it; sending it starts a new run from there.">Edit</button>
      </div>
    );
  }
  return (
    <div className="chat-rerun chat-edit">
      <p className="quiet" data-testid="chat-edit-note">Editing starts a new run from here; the later messages stay in the earlier run.</p>
      <textarea ref={field} className="chat-field" rows={2} value={draft} aria-label={`Edited ${label}`} onChange={(event) => setDraft(event.target.value)}
        data-testid="chat-edit-text" />
      <div className="chat-edit-actions">
        {/* Not while another fork on the screen is starting: it could not act. */}
        {draft.trim() !== "" && (starting || !busy) && (
          <button type="button" className="link-button" aria-label={starting ? undefined : `Send edited: ${label}`} aria-busy={starting} onClick={send}
            data-testid="chat-edit-send">
            {starting ? "Starting…" : "Send edited"}
          </button>
        )}
        {!starting && <button type="button" className="link-button" aria-label={`Cancel edit: ${label}`} onClick={() => { setOpen(false); setRefusal(undefined); }}
          data-testid="chat-edit-cancel">Cancel</button>}
      </div>
      {refusal !== undefined && <p className="quiet" role="alert" data-testid="chat-edit-refusal">{refusal}</p>}
    </div>
  );
}
