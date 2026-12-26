/**
 * What a chat says about another window that saves to the same session. A save notes it, and the chat takes it when it
 * has room for a line.
 */
const noticesByStore = new WeakMap<object, Map<string, string | undefined>>();

function note(store: object, key: string, text: string): void {
  const notices = noticesByStore.get(store) ?? new Map<string, string | undefined>();
  noticesByStore.set(store, notices);
  if (!notices.has(key)) notices.set(key, text);
}

/** An older version saved this session and removed what this window had saved; the save that noticed it put that back. */
export function noteOlderWindow(store: object, recordId: string): void {
  note(
    store,
    `older:${recordId}`,
    "An older version of Omega has this session open too. Each time it saves, it removes the turns of this window; the next save here puts them back. Type /restart in the older window while this one is open, or its last save stays.",
  );
}

/** Another window saved turns in this session. */
export function noteTurnsFromAnotherWindow(
  store: object,
  recordId: string,
  sessionId: string,
): void {
  note(
    store,
    recordId,
    `Another window is also saving to this session. Both windows' turns are kept, but this chat does not see the other's: /resume ${sessionId} loads them all, /fork <name> continues here on its own.`,
  );
}

/**
 * Another window deleted the session (`/delete confirm`), or it was erased, so its messages left this one too. Said each time. `isForgotten`:
 * whether what memory had kept of it is gone as well.
 */
/** What went with the chat besides its messages, for the notice that comes next. */
const wentToo = new WeakMap<object, string>();
export function noteWentToo(store: object, line: string | undefined): void {
  if (line !== undefined) wentToo.set(store, line);
}

export function noteDeletedElsewhere(
  store: object,
  recordId: string,
  isForgotten: boolean | undefined,
  isErased = false,
): void {
  const notices = noticesByStore.get(store) ?? new Map<string, string | undefined>();
  noticesByStore.set(store, notices);
  const more = wentToo.get(store);
  wentToo.delete(store);
  notices.set(
    `deleted:${recordId}`,
    `This chat was ${isErased ? "erased (omega memory erase)" : "deleted in another window (/delete confirm)"}. Its messages are gone from this window too${isForgotten === true ? ", and memory gives nothing of them any more" : ""}.${more === undefined ? "" : ` ${more}`}${isForgotten === false ? " What memory had kept of them could not be taken out, so Omega can still know parts of them; it tries again before your next message." : ""} An answer that was under way is not kept. What you write from now on is saved.`,
  );
}

/** An erase that went on by itself after `/delete confirm` could not take everything out of memory. */
export function noteMemoryLeft(store: object, recordId: string, text: string): void {
  const notices = noticesByStore.get(store) ?? new Map<string, string | undefined>();
  noticesByStore.set(store, notices);
  notices.set(`memory:${recordId}`, text);
}

/** The notice to print now; undefined when there is none or it was already printed. */
export function takeSharedSessionNotice(store: object, recordId: string): string | undefined {
  const notices = noticesByStore.get(store);
  for (const key of [`deleted:${recordId}`, `memory:${recordId}`, `older:${recordId}`, recordId]) {
    const text = notices?.get(key);
    if (text === undefined) continue;
    notices?.set(key, undefined);
    return text;
  }
  return undefined;
}

/**
 * The commands that save the conversation elsewhere, send it to a model or show it. They wait for the look whether
 * another window has deleted it. Every other command works at once: a change of the permission mode holds before the
 * next key, whatever the drive does.
 */
export const READS_THE_CONVERSATION: ReadonlySet<string> = new Set(
  `/again /answer /archive /background /btw /bug /cd /checkpoint /checkpoint-fresh /cloud /compact /continue
  /continue-fresh /copy /deep-research /delegate /export /find /fork /fresh-start /handoff /history /last /last-reply
  /new /offload /plan /recap /regenerate /report-bug /rerun /reset /response /restart /retry /rewind /search /share
  /society /transcript`.split(/\s+/u),
);
