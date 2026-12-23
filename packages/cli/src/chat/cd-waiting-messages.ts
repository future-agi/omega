/**
 * Messages that still wait when `/cd` ends the chat. They are not sent: not by this chat, whose folder the person left,
 * and not by themselves in the new one. The full screen puts them into the message box of the new chat, before what was
 * typed there; line mode has no such box and shows them.
 */
import { pendingChatRelaunch, requestChatRelaunch, takeChatRelaunch } from "./chat-relaunch.js";
import { resolveChatProfileEnvironment } from "./config.js";
import { printableText } from "./directory-trust-inventory.js";
import { fileComposerDraftStore, tuiComposerDraftFilePath } from "./tui/composer-draft-store.js";
import type { TuiTurnQueue } from "./tui/turn-queue.js";

function addNote(request: NonNullable<ReturnType<typeof takeChatRelaunch>>, note: string): void {
  requestChatRelaunch({
    ...request,
    note: request.note === undefined ? note : `${request.note} ${note}`,
  });
}

const count = (messages: readonly string[]): string =>
  messages.length === 1 ? "1 message was" : `${messages.length} messages were`;

const shown = (messages: readonly string[]): string =>
  messages.map((message) => printableText(message)).join("\n  ");

/** Full screen: moves what waits in `queue`, and the unsent text of the saved record `recordId`, into the message box of the new chat. */
export function moveWaitingMessages(
  queue: Pick<TuiTurnQueue, "snapshot" | "commandOf" | "clear">,
  recordId: string | undefined,
  env: NodeJS.ProcessEnv,
): void {
  // `/restart` opens the same chat in the same folder again, so what waits there stays where it is.
  if (pendingChatRelaunch()?.restart !== undefined) return;
  const request = takeChatRelaunch();
  if (request === undefined) return;
  // A command joined to a message is no command, so a waiting one is named and not put into the box.
  const { items } = queue.snapshot();
  const messages = items
    .filter(({ id }) => queue.commandOf(id) === undefined)
    .map(({ input }) => input);
  const commands = items
    .filter(({ id }) => queue.commandOf(id) !== undefined)
    .map(({ input }) => input);
  const next = request.recordId;
  const nextEnv = resolveChatProfileEnvironment(request.cwd, request.env ?? env).env;
  const here = fileComposerDraftStore(env);
  const there = fileComposerDraftStore(nextEnv);
  const typed = recordId === undefined ? undefined : here.load(recordId);
  const text = [
    ...messages,
    ...(typed !== undefined && typed.text.length > 0 ? [typed.text] : []),
  ].join("\n");
  if (next !== undefined && (messages.length > 0 || typed !== undefined))
    there.save(next, { pastes: [], ...typed, text });
  const kept = next !== undefined && there.load(next)?.text === text;
  if (
    kept &&
    recordId !== undefined &&
    tuiComposerDraftFilePath(recordId, env) !== tuiComposerDraftFilePath(next, nextEnv)
  )
    here.clear(recordId);
  // The old session keeps no copy that it would send when somebody opens it again.
  if (items.length > 0) queue.clear();
  const notes = [
    ...(messages.length === 0
      ? []
      : kept
        ? [`${count(messages)} still waiting: not sent, now in the message box.`]
        : [`${count(messages)} still waiting and not sent:\n  ${shown(messages)}`]),
    ...(commands.length > 0 ? [`Not run: ${shown(commands)}`] : []),
  ];
  if (notes.length === 0) requestChatRelaunch(request);
  else addNote(request, notes.join(" "));
}

/** Line mode: shows what waits and is not sent. */
export function showWaitingLines(lines: readonly string[]): void {
  if (lines.length === 0) return;
  const request = takeChatRelaunch();
  if (request !== undefined)
    addNote(request, `${count(lines)} still waiting and not sent:\n  ${shown(lines)}`);
}
