// What a conversation is called wherever Studio names it (Home's rows, the header): one concern, pure. A name someone
// gave it is shown as given. A name Studio or the server made up is not a name: "Conversation N" (made on an agent's
// screen; "Thread N" before STUDIO-10X §4's words, still read as made up), the thread's own id (the server names an
// unnamed thread by its id) and a copy of either ("thread_… (copy)", "Conversation 3 (copy)"). On Home those
// conversations are titled by their first input (STUDIO-10X §6.2), and a copy says it is one. In a workspace
// "Conversation N" stays, as its conversations list says it (workspaceName). No id is ever a title (rule 9).

import type { StudioThread } from "@omega/studio-protocol/client";
import { flatWords, THREAD_NAME_LIMIT, titleOf } from "./title-words.js";

const DEFAULT_NAME = /^(Chat|Conversation|Thread) \d+$/;

/** Whether `name` is one Studio made up for an empty conversation ("Conversation N", or "Thread N" from before). */
export function isMadeUpName(name: string): boolean {
  return DEFAULT_NAME.test(name.trim());
}
/** An id as the server makes them (`thread_<uuid>`, `workflow_run_<uuid>`): the prefixes calm rule 9's scan looks for. */
const ID_NAME = /^(thread|workflow_run|workflow_checkpoint|trace|run)_[0-9a-f][0-9a-f-]{5,}$/;
const COPY = " (copy)";

export interface OwnName {
  /** The name someone gave it, or undefined when it has only a made-up one. */
  readonly name: string | undefined;
  /** A copy of a conversation with a made-up name: its title says "(copy)" after the first input. */
  readonly copy: boolean;
}

export function ownName(thread: Pick<StudioThread, "id" | "name">): OwnName {
  const { base, copies } = baseName(thread.name);
  const madeUp = base === "" || DEFAULT_NAME.test(base) || idLike(thread, base);
  return madeUp ? { name: undefined, copy: copies > 0 } : { name: thread.name.trim(), copy: false };
}

/**
 * The name a workspace shows for a conversation without reading anything, or undefined when it must be read from the
 * first input. Its own name; else "Conversation N" (or a copy's "Conversation N (copy)") as given, since the workspace's
 * conversations list beside it calls it that; an id, or nothing, is never shown, so those are titled by their first input.
 */
export function workspaceName(thread: Pick<StudioThread, "id" | "name">): string | undefined {
  const own = ownName(thread);
  if (own.name !== undefined) return own.name;
  const { base } = baseName(thread.name);
  return base === "" || idLike(thread, base) ? undefined : thread.name.trim();
}

/**
 * The words of a run's input, for a title: a plain string; the last user message of a messages array; else the
 * top-level values that are words or numbers, in order, joined by " · " ("A-2210 · 129 · DE"). Undefined when none.
 */
export function inputTitle(input: unknown): string | undefined {
  if (typeof input === "string") return input.trim() === "" ? undefined : input.trim();
  if (typeof input === "number" || typeof input === "boolean") return String(input);
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const record = input as Readonly<Record<string, unknown>>;
  if (Array.isArray(record.messages)) {
    const user = [...record.messages].reverse().find((item) => isUserText(item));
    if (user !== undefined) return (user as { content: string }).content.trim();
  }
  const words = Object.values(record).flatMap((value) => {
    if (typeof value === "string") return value.trim() === "" ? [] : [value.trim()];
    if (typeof value === "number" && Number.isFinite(value)) return [String(value)];
    if (typeof value === "boolean") return [String(value)];
    return [];
  });
  return words.length === 0 ? undefined : words.join(" · ");
}

/**
 * A conversation's title: its own name, else its first input's words on one line (a copy says so), else undefined. The
 * title is whole (a first input up to a thread name's limit): a view that shows fewer words cuts them with titleOf and
 * keeps this text one hover away (calm rule 15).
 */
export function conversationTitle(thread: Pick<StudioThread, "id" | "name">, firstInput: string | undefined): string | undefined {
  const own = ownName(thread);
  if (own.name !== undefined) return own.name;
  if (firstInput === undefined || firstInput.trim() === "") return undefined;
  const words = flatWords(firstInput);
  const room = own.copy ? THREAD_NAME_LIMIT - COPY.length : THREAD_NAME_LIMIT;
  return `${words.length <= room ? words : titleOf(words, room)}${own.copy ? COPY : ""}`;
}

/** The first run of a conversation whose title has to be read from its input (none when it has its own name). */
export function firstRunToRead(thread: Pick<StudioThread, "id" | "name" | "runs">): string | undefined {
  return ownName(thread).name === undefined ? thread.runs[0]?.id : undefined;
}

function baseName(name: string): { readonly base: string; readonly copies: number } {
  let base = name.trim();
  let copies = 0;
  while (base.endsWith(COPY)) { base = base.slice(0, -COPY.length).trimEnd(); copies += 1; }
  return { base, copies };
}

const idLike = (thread: Pick<StudioThread, "id">, base: string) => base === thread.id || ID_NAME.test(base);

const isUserText = (item: unknown) =>
  typeof item === "object" && item !== null && (item as { role?: unknown }).role === "user" && typeof (item as { content?: unknown }).content === "string"
  && (item as { content: string }).content.trim() !== "";
