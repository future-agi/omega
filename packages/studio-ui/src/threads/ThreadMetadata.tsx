// A conversation's metadata, under its row (one place, beside rename): key/value lines, read-only until Edit. Edit opens a JSON
// object editor of the keys a person may change; Save replaces the thread's metadata with it (the server puts the keys it
// stamped back), and a refusal is said in one line with the edit kept. Keys the server stamped are shown, marked, and never in the editor.

import { useEffect, useId, useRef, useState, type ReactElement } from "react";
import type { StudioRunView, StudioThread } from "@omega/studio-protocol/client";
import { useLoad } from "../app/hooks.js";
import { isRefusalWords } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { JsonEditor } from "../fork/JsonEditor.js";
import { editableMetadata, metadataLines, parseMetadataEdit } from "./thread-metadata.js";

export interface ThreadMetadataProps {
  readonly thread: StudioThread;
  /** Replaces the thread's metadata; rejects with the server's refusal. */
  readonly save: (metadata: StudioThread["metadata"]) => Promise<void>;
  /** Hides the panel; the row puts focus back on the control that opened it. */
  readonly close: () => void;
  /** The reason the caller's list refuses changing the conversation (caller-may.ts): Edit is off with it. */
  readonly refused?: string | null;
}

export function ThreadMetadata({ thread, save, close, refused = null }: ThreadMetadataProps): ReactElement {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  // What the editor was opened with: Save replaces the whole object, so it must not overwrite a change made since.
  const [seed, setSeed] = useState<string | undefined>();
  const lines = metadataLines(thread.metadata);
  // Scoped by useId, so two panels (or two rows of one thread) never share the Edit button's id.
  const editId = `${useId()}thread-metadata-edit`;
  // Opening the panel puts focus on Edit, the control the panel starts from. Leaving the editor (Cancel, or a save that
  // settles later) moves it back only while focus is in the panel or lost, never from someone typing elsewhere.
  const section = useRef<HTMLElement>(null);
  const opened = useRef(false);
  useEffect(() => {
    if (editing) return;
    const active = document.activeElement;
    const lost = active === null || active === undefined || active === document.body;
    if (!opened.current || lost || section.current?.contains(active) === true) document.getElementById(editId)?.focus();
    opened.current = true;
  }, [editing, editId]);
  const edit = () => {
    setText(JSON.stringify(editableMetadata(thread.metadata), null, 2)); setSeed(JSON.stringify(editableMetadata(thread.metadata)));
    setProblem(undefined); setEditing(true);
  };
  const submit = () => {
    if (saving) return;
    if (seed !== JSON.stringify(editableMetadata(thread.metadata))) {
      setProblem("This chat's metadata changed since you opened it. Cancel and open Edit again."); return;
    }
    const edited = parseMetadataEdit(text, thread.metadata);
    if (!edited.ok) { setProblem(edited.message); return; }
    setProblem(undefined); setSaving(true);
    save(edited.metadata).then(
      () => { setSaving(false); setEditing(false); },
      // A refusal (the row says it in the one wording, "Your role can't …") is said as it is.
      (error: unknown) => { const said = error instanceof Error ? error.message : String(error); setSaving(false); setProblem(isRefusalWords(said) ? said : `Could not save: ${said}`); }
    );
  };
  return (
    <section ref={section} className="thread-metadata" aria-label={`Metadata of ${thread.name}`} data-testid="thread-metadata">
      {lines.length === 0 ? <EmptyMetadata thread={thread} /> : (
        <dl className="thread-metadata-lines">
          {lines.map((line) => (
            <div key={line.key} className="thread-metadata-line" data-testid="thread-metadata-line" data-key={line.key}>
              <dt>{line.key}</dt>
              <dd>{line.text}{line.locked && <span className="quiet"> (set by the server)</span>}</dd>
            </div>
          ))}
        </dl>
      )}
      {editing ? (
        <>
          <JsonEditor initial={text} label={`Metadata of ${thread.name}`} onChange={setText} />
          <p className="quiet">Save replaces all metadata except keys set by the server.</p>
          {problem !== undefined && <p className="problem" role="alert" data-testid="thread-metadata-problem">{problem}</p>}
          <div className="thread-metadata-actions">
            <button type="button" className="button" onClick={submit} data-testid="thread-metadata-save">{saving ? "Saving…" : "Save"}</button>
            <button type="button" className="link-button" onClick={() => { setEditing(false); setProblem(undefined); }} data-testid="thread-metadata-cancel">Cancel</button>
          </div>
        </>
      ) : (
        <div className="thread-metadata-actions">
          {/* Refused, Edit stays focusable (aria-disabled) so opening the panel from the keyboard keeps focus in it; the reason is on its own line. */}
          <button type="button" className="link-button" id={editId} onClick={() => { if (refused === null) edit(); }} aria-disabled={refused === null ? undefined : true} title={refused ?? undefined} data-testid="thread-metadata-edit">Edit</button>
          <button type="button" className="link-button" onClick={close} data-testid="thread-metadata-close">Hide</button>
        </div>
      )}
      {!editing && <RefusedNote reason={refused} />}
    </section>
  );
}

/**
 * The panel with no line of the conversation's own: why, when metadata exists elsewhere. A run start sends the caller's
 * metadata on the run, not the conversation it makes, so the first run's request (`?include=request`, without the keys the
 * server owns) is shown in its place; a conversation that holds only the server's record of the keys it stamped says that
 * record is not shown. With neither, "No metadata.".
 */
function EmptyMetadata({ thread }: { readonly thread: StudioThread }): ReactElement {
  const stampOnly = Object.keys(thread.metadata).length > 0;
  const firstRunId = thread.runs[0]?.id;
  return firstRunId === undefined ? <NoMetadata stampOnly={stampOnly} /> : <FirstRunMetadata runId={firstRunId} stampOnly={stampOnly} />;
}

function NoMetadata({ stampOnly }: { readonly stampOnly: boolean }): ReactElement {
  return (
    <p className="quiet thread-metadata-empty">
      {stampOnly ? "No metadata of its own. It holds only the server's record of the keys it set, which is not shown." : "No metadata."}
    </p>
  );
}

function FirstRunMetadata({ runId, stampOnly }: { readonly runId: string; readonly stampOnly: boolean }): ReactElement {
  const read = useLoad(`run-request:${runId}`, (api) => api.send<StudioRunView>("GET", `/studio/v1/runs/${encodeURIComponent(runId)}?include=request`));
  const metadata = read.state === "ready" ? read.value.request?.metadata : undefined;
  const lines = metadata === undefined ? [] : metadataLines(metadata);
  if (lines.length === 0) return <NoMetadata stampOnly={stampOnly} />;
  return (
    <>
      <p className="quiet thread-metadata-empty" data-testid="thread-metadata-first-run">No metadata on this conversation. Its first run was started with this metadata:</p>
      <dl className="thread-metadata-lines">
        {lines.map((line) => (
          <div key={line.key} className="thread-metadata-line" data-testid="thread-metadata-first-run-line" data-key={line.key}>
            <dt>{line.key}</dt>
            <dd>{line.text}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}
