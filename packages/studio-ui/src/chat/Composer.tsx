// The message box (UX spec §4.13): Enter (or Mod+Enter) sends, Shift+Enter is a new line. While the agent is
// answering, Send becomes Stop and a new message waits: the box keeps what is typed, nothing is sent, and
// one plain line beside Send or Stop says "Wait for the answer or stop it". A refused send says why in the same place; a stopped deployment's refusal comes with Resume (ChatStop.tsx).
// Under omega serve that stop line and Resume are Chat's one stop UI; elsewhere (omega dev) the stopped notice above the
// message box says the deployment is stopped and how to resume it (deployment/DeploymentStopNotice.tsx).

import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type FormEvent, type KeyboardEvent, type ReactElement, type ReactNode } from "react";
import { keysReach } from "../app/modal-stack.js";
import { STUDIO_CHAT_IMAGES_LIMIT_BYTES, STUDIO_CHAT_IMAGES_MAX, STUDIO_CHAT_IMAGE_TYPES, type StudioChatImage } from "@omega/studio-protocol/client";
import { Icon } from "../icons/icons.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { DeploymentStopNotice } from "../deployment/DeploymentStopNotice.js";
import { servedBy } from "../deployment/stop-words.js";
import { useUnsentText } from "../input/carried-text.js";
import { useComposerRefusal } from "../input/composer-refusal.js";
import { StopAndUndo } from "../run/StopAndUndo.js";
import { ComposerBox } from "../input/ComposerBox.js";
import { lazyChunk } from "../app/lazy-chunk.js";
import type { ChatStopProps } from "./ChatStop.js";
import { BUSY_COPY, STOP_REFUSED, STOP_REFUSED_SERVER } from "./useChat.js";

// A stop refusal, the stopped line and Resume (ChatStop.tsx): a separate chunk, requested as this module loads.
const ChatStop = lazyChunk<ChatStopProps>(() => import("./ChatStop.js").then((module) => module.ChatStop));

export interface ComposerProps {
  readonly title: string;
  readonly answering: boolean;
  readonly sending: boolean;
  readonly problem: string | undefined;
  /** Resolves true once sent; a refused message stays in the box. */
  readonly onSend: (message: string, images: readonly StudioChatImage[]) => Promise<boolean>;
  readonly onStop: () => void;
  /** Stops the answering run and deletes it (a native LangGraph thread run); absent where it cannot. */
  readonly onStopAndUndo?: (() => void) | undefined;
  /** Offer "Add image": only where the send takes images (a LangGraph MessagesState chat). */
  readonly images?: boolean;
  /** One line above the box (what the next reply will and will not carry). */
  readonly above?: ReactNode | undefined;
  /** Send starts a new conversation (there is no thread yet): the caller's list must allow starting one as well as running. */
  readonly startsConversation?: boolean | undefined;
  /** Why Send cannot go yet (the chosen assistant lacks a required value): Send is disabled and this is said beside it. */
  readonly blocked?: string | undefined;
  /** The most characters a message may have; a longer one is told while it is typed, and Send waits. */
  readonly limit?: number | undefined;
  /** The conversation is still being read: a message now would start a new branch (useChat refuses it), so Send waits for the read. */
  readonly reading?: boolean | undefined;
  /** The conversation the box writes to: a message Enter queued while it was read is sent only to it. */
  readonly thread?: string | undefined;
  /** The agent the chat is with: what was typed for it and not sent (on its card on Home, in its Graph) is in the box when the chat opens, and what the box still holds is kept for it when the chat closes. */
  readonly entryId?: string | undefined;
}

interface Chosen extends StudioChatImage { readonly id: number; readonly src: string; readonly bytes: number }

const TYPES: readonly string[] = STUDIO_CHAT_IMAGE_TYPES;
const TYPE_COPY = "Only PNG, JPEG, GIF and WebP images can be sent.";
const COUNT_COPY = `A message can carry up to ${String(STUDIO_CHAT_IMAGES_MAX)} images.`;
const BROKEN_COPY = "This file can't be opened as a picture. Choose another one.";
const SIZE_COPY = "Images in one message can be at most 512 KB in total. Choose smaller images.";
const TEXT_COPY = "Add a message to send with the image.";

function readImage(file: File): Promise<{ readonly mediaType: string; readonly data: string; readonly src: string; readonly bytes: number }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("The image could not be read."));
    reader.onload = () => {
      const src = String(reader.result);
      const comma = src.indexOf(",");
      resolve({ mediaType: file.type, data: src.slice(comma + 1), src, bytes: file.size });
    };
    reader.readAsDataURL(file);
  });
}

/** Whether the browser can draw the file: its name alone says nothing, and a model refuses the whole chat over one it cannot read. */
async function isPicture(file: File): Promise<boolean> {
  if (typeof createImageBitmap !== "function") return true;
  try { (await createImageBitmap(file)).close(); return true; } catch { return false; }
}

export interface ComposerDraft {
  /** Fill and focus the message box without sending. */
  fill: (question: string) => void;
}

export const Composer = forwardRef<ComposerDraft, ComposerProps>(function Composer(
  { title, answering, sending, problem, onSend, onStop, onStopAndUndo, images = false, above, startsConversation = false, blocked: chosenBlocked, limit, reading = false, thread, entryId }, draft
): ReactElement {
  const [text, setText] = useState("");
  const [tried, setTried] = useState(false);
  const [chosen, setChosen] = useState<readonly Chosen[]>([]);
  const [refusal, setRefusal] = useState<string | undefined>();
  // A message Enter took while the conversation was read, and which conversation it was typed in.
  const [queuedFor, setQueuedFor] = useState<{ readonly thread: string | undefined } | undefined>();
  const blocked = limit === undefined || text.length <= limit ? chosenBlocked
    : `${text.length.toLocaleString("en-US")} of ${limit.toLocaleString("en-US")} characters: shorten the message to send it.`;
  const serving = servedBy(useOptionalConnection()?.connection.info);
  const nextId = useRef(0);
  const picker = useRef<HTMLInputElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const typed = useRef("");
  typed.current = text;
  // The message on its way: it is not unsent text while it goes.
  const going = useRef<string | undefined>();
  const handBack = useUnsentText(entryId, title, {
    thread, wordsOnly: true,
    show: (unsent) => { typed.current = unsent.text; setText(unsent.text); },
    left: () => typed.current.trim() === "" || typed.current === going.current ? undefined : { text: typed.current, input: typed.current }
  });
  useImperativeHandle(draft, () => ({ fill(question) { setText(question); setTried(false); field.current?.focus(); } }), []);
  const total = (list: readonly Chosen[]) => list.reduce((sum, image) => sum + image.bytes, 0);
  // A caller the server's list refuses to run (or, with no conversation yet, to start one) is not handed a box that takes typing and
  // then sends nothing: the box is read-only, Send is off in the refused look, and the note under it says why.
  const refusedRun = useComposerRefusal(startsConversation);
  const send = () => {
    if (refusedRun !== null) return;
    if (answering || sending) { setTried(true); return; }
    if (blocked !== undefined) return;
    if (reading) {
      if (text.trim() !== "") setQueuedFor({ thread });
      else if (chosen.length > 0) setRefusal(TEXT_COPY);
      return;
    }
    if (text.trim() === "") {
      if (chosen.length > 0) setRefusal(TEXT_COPY);
      return;
    }
    const sent = text, attached = chosen;
    setTried(false);
    setRefusal(undefined);
    going.current = sent;
    void onSend(sent, attached.map(({ mediaType, data }) => ({ mediaType, data }))).then((ok) => {
      going.current = undefined;
      if (!ok) { handBack({ text: sent, input: sent }); return; }
      // What was typed on while it went stays.
      setText((current) => (current.startsWith(sent) ? current.slice(sent.length) : current));
      setChosen((current) => (current === attached ? [] : current));
    });
  };
  const latestSend = useRef(send);
  latestSend.current = send;
  // Sent once its own conversation is read; another conversation shown in the meantime drops it (the text stays in the box).
  useEffect(() => {
    if (queuedFor === undefined) return;
    if (queuedFor.thread !== thread) { setQueuedFor(undefined); return; }
    if (reading) return;
    setQueuedFor(undefined);
    latestSend.current();
  }, [reading, queuedFor, thread]);
  const choose = async (files: readonly File[]) => {
    if (files.some((file) => !TYPES.includes(file.type))) { setRefusal(TYPE_COPY); return; }
    if (chosen.length + files.length > STUDIO_CHAT_IMAGES_MAX) { setRefusal(COUNT_COPY); return; }
    if (total(chosen) + files.reduce((sum, file) => sum + file.size, 0) > STUDIO_CHAT_IMAGES_LIMIT_BYTES) { setRefusal(SIZE_COPY); return; }
    if (!(await Promise.all(files.map(isPicture))).every(Boolean)) { setRefusal(BROKEN_COPY); return; }
    try {
      const read = await Promise.all(files.map(readImage));
      setRefusal(undefined);
      setChosen((current) => [...current, ...read.map((image) => ({ ...image, mediaType: image.mediaType as StudioChatImage["mediaType"], id: nextId.current++ }))]);
    } catch (error) { setRefusal(error instanceof Error ? error.message : "The image could not be read."); }
  };
  // Mod+. stops the reply being written, wherever focus is.
  const stop = useRef(onStop);
  stop.current = answering ? onStop : () => undefined;
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === "." && keysReach()) { event.preventDefault(); stop.current(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const onSubmit = (event: FormEvent) => { event.preventDefault(); send(); };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); send(); }
  };
  const refused = problem === STOP_REFUSED || problem === STOP_REFUSED_SERVER;
  const shown = refused ? undefined : problem;
  const note = refusedRun ?? shown ?? refusal ?? (answering ? BUSY_COPY : undefined);
  return (
    <form className="chat-composer" onSubmit={onSubmit} data-testid="chat-composer" data-answering={answering} {...(refusedRun === null ? {} : { "data-refused": "true" })}>
      {above}
      {!serving && <DeploymentStopNotice />}
      {images && (
        <ul className="chat-attachments" data-testid="chat-attachments" aria-label="Images to send">
          {chosen.map((image, at) => (
            <li key={image.id} className="chat-attachment">
              <img className="chat-thumb" src={image.src} alt={`Image ${String(at + 1)} to send`} />
              <button type="button" className="button" data-variant="secondary" aria-label={`Remove image ${String(at + 1)}`} data-testid="chat-remove-image"
                onClick={() => { setChosen((current) => current.filter((one) => one.id !== image.id)); setRefusal(undefined); }}>Remove</button>
            </li>
          ))}
        </ul>
      )}
      <ComposerBox
        field={<>
          <label className="sr-only" htmlFor="chat-input">Message {title}</label>
          <textarea ref={field} id="chat-input" className="chat-field" rows={2} value={text} placeholder={`Message ${title}`} aria-describedby="chat-note"
            readOnly={refusedRun !== null} {...(refusedRun === null ? {} : { "aria-readonly": true })}
            onChange={(event) => { const next = event.target.value; setText(next); setTried(false); if (next.trim() === "") setQueuedFor(undefined); }} onKeyDown={onKeyDown} data-testid="chat-input" />
        </>}
        note={<>
          {queuedFor !== undefined && queuedFor.thread === thread && <p className="chat-note quiet" data-testid="chat-queued" aria-live="polite">Sends when this chat has loaded.</p>}
          <p id="chat-note" className={shown !== undefined ? "problem chat-note" : "quiet chat-note"} role="status" data-testid="chat-note"
            data-tried={tried}>
            {refusedRun !== null ? <RefusedNote reason={refusedRun} /> : note ?? ""}
          </p>
          {blocked !== undefined && !answering && <p id="chat-blocked" className="problem chat-note" data-testid="chat-blocked">{blocked}</p>}
          <ChatStop refusal={refused ? problem : undefined} />
        </>}
        actions={<>
          {images && (
            <>
              <input ref={picker} type="file" className="sr-only" accept={STUDIO_CHAT_IMAGE_TYPES.join(",")} multiple tabIndex={-1} aria-hidden="true"
                data-testid="chat-add-image"
                onChange={(event) => { const files = [...(event.target.files ?? [])]; event.target.value = ""; if (files.length > 0) void choose(files); }} />
              <button type="button" className="button" data-variant="secondary" onClick={() => picker.current?.click()} data-testid="chat-add-image-button"
                disabled={refusedRun !== null} {...(refusedRun === null ? {} : { "data-refused": "true" })}>Add image</button>
            </>
          )}
          {answering
            ? (
              <>
                {onStopAndUndo !== undefined && <StopAndUndo testId="chat-stop-undo" onUndo={onStopAndUndo} />}
                <button type="button" className="button" data-variant="secondary" onClick={onStop} data-testid="chat-stop" data-part="send" aria-keyshortcuts="Meta+. Control+.">
                  <Icon name="stop" /> Stop
                </button>
              </>
            )
            : <button type="submit" className="button" data-variant="primary" data-testid="chat-send" data-part="send" aria-keyshortcuts="Enter"
              disabled={refusedRun !== null || blocked !== undefined || reading} title={refusedRun ?? undefined}
              {...(refusedRun !== null || blocked !== undefined ? { "data-refused": "true" } : {})}
              aria-describedby={blocked === undefined ? undefined : "chat-blocked"}>Send</button>}
        </>} />
    </form>
  );
});
