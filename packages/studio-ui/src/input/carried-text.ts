// Text typed for an agent and not sent yet (one concern). It belongs to the agent and to one conversation of it, or to a new
// one (no thread), not to the box it was typed in: a card on Home, Chat's box (chat/Composer.tsx) and the workspace's
// (input/Composer.tsx) take it as they open and hand it back as they close, so Open, Back, Forward and Chat | Graph keep it.
// Page lifetime only, and never given to another connection, project or signed-in user (home/send-identity.ts); over a Reload
// that the page offers it waits in the tab for the same project and the same signed-in person (app/reload-keeping-text.ts).

import { useCallback, useEffect, useRef } from "react";
import type { JsonValue, StudioInfo } from "@omega/studio-protocol";
import { useOptionalConnection } from "../connection/ConnectionProvider.js"; import type { StudioConnection } from "../connection/connection.js";
import { captureSendIdentity, type SendIdentity } from "../home/send-identity.js"; import { keepOverReload, letWaitingGo, takeWaiting, type KeptText } from "../app/reload-keeping-text.js";

export interface Unsent {
  /** The words, for a card and a message box; empty when the input holds more than words. */
  readonly text: string;
  /** The run's input it stands for: what a form shows. */
  readonly input: JsonValue;
  /** The JSON box's own text, when it was typed there. */
  readonly raw?: string | undefined;
}
export interface HeldText extends Unsent {
  readonly entry: { readonly id: string; readonly label: string };
  readonly identity: SendIdentity;
  readonly thread: string | undefined;
}

const held = new WeakMap<object, HeldText[]>();
/** What is held on this page for a connection; Home shows it on the cards (home/HomeScreen.tsx). */
export function heldText(connection: object): HeldText[] {
  const known = held.get(connection);
  if (known !== undefined) return known;
  const list: HeldText[] = [];
  held.set(connection, list);
  // What an earlier connection of this page left here is given to nobody, so it is not kept either.
  keepOverReload(() => list.flatMap((item) => (item.identity === captureSendIdentity(connection as StudioConnection) ? keptOf(connection, item) : [])));
  return list;
}

/**
 * The project, without its server's version, which an update changes, and the person the server answers for (none under omega
 * dev): undefined where the project is not known.
 */
function ownerOf(connection: object, identity: SendIdentity): string | undefined {
  const { info } = connection as { readonly info?: StudioInfo | undefined };
  const caller = info === undefined || !Object.hasOwn(info, "caller") ? undefined : info.caller;
  try {
    return JSON.stringify([(JSON.parse(identity.project) as unknown[]).slice(1), caller == null ? null : [caller.kind, Object.hasOwn(caller, "id") ? caller.id : null, caller.name]]);
  } catch { return undefined; }
}
const keptOf = (connection: object, { entry, identity, thread, text, input, raw }: HeldText): KeptText[] => {
  const owner = ownerOf(connection, identity);
  return owner === undefined ? [] : [{ entry, thread, owner, text, input, raw }];
};
/** What waited over a Reload is held from now on, as if this page had been there all the time. */
export function takeReloaded(connection: object, identity: SendIdentity): void {
  for (const { entry, thread, text, input, raw } of takeWaiting(() => ownerOf(connection, identity))) holdText(connection, identity, entry, thread, { text, input: input as JsonValue, raw });
}
/** A project by its name, source and stored place, without its server, whose version an update changes; undefined where nothing is stored that tells it from another. */
function storedProject(identity: SendIdentity): string | undefined {
  try {
    const parts = (JSON.parse(identity.project) as unknown[]).slice(1);
    return typeof parts[3] === "string" ? JSON.stringify(parts) : undefined;
  } catch { return undefined; }
}
/**
 * After a lost connection the same key is accepted at the same stored project again: what was typed there for a new conversation
 * stands on its card again, the newest of an agent's. What a send took (`sent`) stays with that send, and a card with newer text keeps it.
 */
export function takeReturned(connection: object, identity: SendIdentity, sent: (item: HeldText) => boolean): void {
  const list = heldText(connection), project = storedProject(identity);
  if (project === undefined) return;
  for (const item of [...list].reverse()) {
    if (item.identity === identity || item.thread !== undefined || item.identity.api !== identity.api || storedProject(item.identity) !== project || sent(item)) continue;
    if (indexOf(list, identity, item.entry.id, undefined) < 0) list.splice(list.indexOf(item), 1, { ...item, identity });
  }
}
/** Once the page asks for a key, somebody else can be the one who signs in: what waited over a Reload is let go. */
export function useKeyAskedLetsTextGo(gate: string): void {
  const asks = gate === "no-token" || gate === "rejected" || gate === "forbidden";
  useEffect(() => { if (asks) letWaitingGo(); }, [asks]);
}

const indexOf = (list: readonly HeldText[], identity: SendIdentity, entryId: string, thread: string | undefined) =>
  list.findIndex((item) => item.identity === identity && item.entry.id === entryId && item.thread === thread);

/** Holds `unsent` in the place of what was held for that agent and conversation; undefined forgets it. */
export function holdText(connection: object, identity: SendIdentity, entry: HeldText["entry"], thread: string | undefined, unsent: Unsent | undefined): void {
  const list = heldText(connection), at = indexOf(list, identity, entry.id, thread);
  const items = unsent === undefined ? [] : [{ entry, identity, thread, ...unsent }];
  if (at >= 0) list.splice(at, 1, ...items); else list.push(...items);
}

/** What is held for that agent and conversation, once. `wordsOnly`: a box that shows nothing else leaves other input where it is. */
export function takeText(connection: object, identity: SendIdentity, entryId: string, thread: string | undefined, wordsOnly = false): Unsent | undefined {
  const list = heldText(connection), at = indexOf(list, identity, entryId, thread);
  if (at < 0 || (wordsOnly && list[at]!.text === "")) return undefined;
  return list.splice(at, 1)[0];
}

export interface UnsentBox {
  readonly thread: string | undefined;
  readonly wordsOnly?: boolean;
  /** Puts what is held in the box, which has just opened. */
  readonly show: (unsent: Unsent) => void;
  /** What the box holds and has not sent, as it closes. */
  readonly left: () => Unsent | undefined;
}

/**
 * A box's part: it takes what is held as it opens and hands back what is left as it closes. Returns what a send calls when the
 * message did not go: a box that has closed meanwhile hands it back then.
 */
export function useUnsentText(entryId: string | undefined, label: string, box: UnsentBox): (unsent: Unsent) => void {
  const connection = useOptionalConnection()?.connection;
  const latest = useRef(box);
  latest.current = box;
  const closed = useRef<((unsent: Unsent) => void) | undefined>();
  useEffect(() => {
    if (connection === undefined || entryId === undefined) return;
    const identity = captureSendIdentity(connection);
    const hold = (unsent: Unsent) => holdText(connection, identity, { id: entryId, label }, latest.current.thread, unsent);
    closed.current = undefined;
    takeReloaded(connection, identity);
    const reload = keepOverReload(() => {
      const left = latest.current.left();
      return left === undefined ? [] : keptOf(connection, { entry: { id: entryId, label }, identity: captureSendIdentity(connection), thread: latest.current.thread, ...left });
    });
    const found = takeText(connection, identity, entryId, latest.current.thread, latest.current.wordsOnly);
    if (found !== undefined) latest.current.show(found);
    return () => {
      reload();
      closed.current = hold;
      const left = latest.current.left();
      if (left !== undefined) hold(left);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the box opens for one agent of one connection; its label and conversation are read as it closes
  }, [connection, entryId]);
  return useCallback((unsent) => { closed.current?.(unsent); }, []);
}
