// A chat as a file (one concern): what "Save as a file" in a chat's menu writes, and "Open a saved chat…" reads in another
// Studio. The page may ask its own server only, so the chat goes across as a file and not over the network. The file holds the
// one request the server's import takes (POST /studio/v1/threads/import): the agent, the chat's name, where it was read, and
// each run's saved points, exactly as read. The key, the page's link, the chat's metadata and what the server says of itself are
// never in it. A file of another form is refused in one plain line, before anything is asked.

import {
  STUDIO_THREAD_IMPORT_MAX_BYTES,
  STUDIO_THREAD_IMPORT_MAX_CHECKPOINTS,
  STUDIO_THREAD_IMPORT_MAX_RUN_CHECKPOINTS,
  STUDIO_THREAD_IMPORT_MAX_RUNS,
  type StudioCheckpoint,
  type StudioClient,
  type StudioThread,
  type StudioThreadImportRequest,
  type StudioThreadImportRun,
} from "@omega/studio-protocol/client";
import { isRecord } from "../util/shared-guards.js";

export const CHAT_FILE_FORMAT = "omega-studio-chat";
/** Raised when what the file holds changes; a file with another number is refused. */
export const CHAT_FILE_VERSION = 1;
/** The largest page of history the server answers (`STUDIO_THREAD_HISTORY_MAX_LIMIT`). */
const HISTORY_PAGE = 200;
const MAX_NAME = 200;
/** A file is not even read above this: far over what an import takes, however it was laid out. */
const MAX_FILE_BYTES = 10 * STUDIO_THREAD_IMPORT_MAX_BYTES;

export const CHAT_FILE_NOT_ONE =
  "That file is not a saved chat, or a part of it is missing. Choose a file that “Save as a file” made in Studio.";
export const CHAT_FILE_NEWER =
  "That chat was saved by a newer Studio. Update Omega here, then open it again.";
export const CHAT_FILE_OLDER =
  "That chat was saved in an older form, which this Studio does not open. Save it again with the Omega you use here.";
export const CHAT_FILE_TOO_LARGE = `That chat is too large to open in another Studio: a file holds at most ${STUDIO_THREAD_IMPORT_MAX_RUNS} turns, ${STUDIO_THREAD_IMPORT_MAX_RUN_CHECKPOINTS} checkpoints a turn, ${STUDIO_THREAD_IMPORT_MAX_CHECKPOINTS} checkpoints and 2 MB.`;
export const CHAT_FILE_NO_ENTRY =
  "That chat belongs to no agent, so another Studio could not open it.";
export const CHAT_FILE_NO_RUNS = "This chat has no turns yet, so there is nothing to save.";
export const CHAT_FILE_NOT_WHOLE =
  "The chat could not be read to its end, so nothing was saved. Try again.";
export const CHAT_FILE_OWN_PROCESS =
  "This agent keeps its chats in its own program, so another Studio could not open a saved one";
export const CHAT_FILE_OPEN_TURN = "A turn has not ended yet. Save the chat when it has";

/** A refusal in one plain line, said as it is. */
export class ChatFileRefusal extends Error {}

const own = (value: unknown, key: string): unknown =>
  isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;
const words = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/** The statuses of a run that goes on: its last saved point is not its end, and a copy would show it as finished. */
const NOT_ENDED: ReadonlySet<string> = new Set(["queued", "running", "waiting", "paused"]);

/** Why a chat cannot be saved now, or undefined: what the import refuses is not saved in the first place. */
export function chatSaveUnavailable(
  entryKind: string | undefined,
  runs: readonly { readonly status: string }[],
): string | undefined {
  if (entryKind === "bridge" || entryKind === "omega-agent") return CHAT_FILE_OWN_PROCESS;
  if (runs.length === 0) return "No turns yet";
  return runs.some((run) => NOT_ENDED.has(run.status)) ? CHAT_FILE_OPEN_TURN : undefined;
}

const tooLarge = (request: StudioThreadImportRequest): boolean =>
  request.runs.length > STUDIO_THREAD_IMPORT_MAX_RUNS ||
  request.runs.some((run) => run.checkpoints.length > STUDIO_THREAD_IMPORT_MAX_RUN_CHECKPOINTS) ||
  request.runs.reduce((sum, run) => sum + run.checkpoints.length, 0) >
    STUDIO_THREAD_IMPORT_MAX_CHECKPOINTS ||
  new TextEncoder().encode(JSON.stringify(request)).byteLength > STUDIO_THREAD_IMPORT_MAX_BYTES;

/**
 * Reads a chat's whole history from its own server (newest first, paged) as the request an import takes: runs oldest first,
 * each with its saved points oldest first. `origin` is the server's address, which the import keeps with each run.
 */
export async function readChat(
  api: Pick<StudioClient, "threadHistory">,
  thread: StudioThread,
  origin: string,
): Promise<StudioThreadImportRequest> {
  if (!words(thread.entryId)) throw new ChatFileRefusal(CHAT_FILE_NO_ENTRY);
  const byRun = new Map<string, StudioCheckpoint[]>();
  const kept = new Set<string>(),
    cursors = new Set<string>();
  let before: string | undefined;
  for (;;) {
    const page = await api.threadHistory(thread.id, {
      limit: HISTORY_PAGE,
      ...(before === undefined ? {} : { before }),
    });
    for (const { runId, checkpoint } of page.items) {
      // A fork keeps its parent's saved points, so a page can start again inside an earlier one: each run's point once.
      const key = JSON.stringify([runId, checkpoint.id]);
      if (kept.has(key)) continue;
      kept.add(key);
      const run = byRun.get(runId);
      if (run === undefined) byRun.set(runId, [checkpoint]);
      else run.push(checkpoint);
    }
    if (kept.size > STUDIO_THREAD_IMPORT_MAX_CHECKPOINTS)
      throw new ChatFileRefusal(CHAT_FILE_TOO_LARGE);
    const next = page.before;
    if (typeof next !== "string" || page.items.length === 0) break;
    // A page that ends where an earlier one did would leave the rest unread: nothing is saved rather than a part.
    if (cursors.has(next)) throw new ChatFileRefusal(CHAT_FILE_NOT_WHOLE);
    cursors.add(next);
    before = next;
  }
  if (byRun.size === 0) throw new ChatFileRefusal(CHAT_FILE_NO_RUNS);
  const runs: StudioThreadImportRun[] = [...byRun]
    .reverse()
    .map(([runId, points]) => ({ runId, checkpoints: points.reverse() }));
  const name = thread.name;
  const request: StudioThreadImportRequest = {
    entryId: thread.entryId,
    ...(words(name) && name.length <= MAX_NAME && name !== thread.id ? { name } : {}),
    source: { url: origin, threadId: thread.id },
    runs,
  };
  if (tooLarge(request)) throw new ChatFileRefusal(CHAT_FILE_TOO_LARGE);
  return request;
}

/** The file's text. */
export function chatFileText(chat: StudioThreadImportRequest): string {
  return `${JSON.stringify({ format: CHAT_FILE_FORMAT, version: CHAT_FILE_VERSION, chat })}\n`;
}

/** The file's name: `refund-question.chat.json`. */
export function chatFileName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return `${slug === "" ? "chat" : slug}.chat.json`;
}

/** Reads a saved chat, or refuses (ChatFileRefusal). The server checks every saved point itself when it is opened. */
export function parseChatFile(text: string): StudioThreadImportRequest {
  let file: unknown;
  try {
    file = JSON.parse(text);
  } catch {
    throw new ChatFileRefusal(CHAT_FILE_NOT_ONE);
  }
  const version = own(file, "version");
  if (own(file, "format") !== CHAT_FILE_FORMAT || !Number.isInteger(version))
    throw new ChatFileRefusal(CHAT_FILE_NOT_ONE);
  if (version !== CHAT_FILE_VERSION)
    throw new ChatFileRefusal(
      (version as number) > CHAT_FILE_VERSION ? CHAT_FILE_NEWER : CHAT_FILE_OLDER,
    );
  const chat = own(file, "chat"),
    entryId = own(chat, "entryId"),
    name = own(chat, "name"),
    source = own(chat, "source"),
    url = own(source, "url"),
    threadId = own(source, "threadId"),
    runs = own(chat, "runs");
  if (!words(entryId) || !words(url) || !words(threadId) || !Array.isArray(runs))
    throw new ChatFileRefusal(CHAT_FILE_NOT_ONE);
  const request: StudioThreadImportRequest = {
    entryId,
    ...(words(name) ? { name } : {}),
    source: { url, threadId },
    runs: (runs as unknown[]).map((run) => {
      const runId = own(run, "runId"),
        checkpoints = own(run, "checkpoints");
      if (!words(runId) || !Array.isArray(checkpoints) || checkpoints.length === 0)
        throw new ChatFileRefusal(CHAT_FILE_NOT_ONE);
      return { runId, checkpoints: checkpoints as StudioCheckpoint[] };
    }),
  };
  if (request.runs.length === 0) throw new ChatFileRefusal(CHAT_FILE_NOT_ONE);
  if (tooLarge(request)) throw new ChatFileRefusal(CHAT_FILE_TOO_LARGE);
  return request;
}

/** Reads the chosen file. */
export async function readChatFile(
  file: Pick<File, "size" | "text">,
): Promise<StudioThreadImportRequest> {
  if (file.size > MAX_FILE_BYTES) throw new ChatFileRefusal(CHAT_FILE_TOO_LARGE);
  let text: string;
  try {
    text = await file.text();
  } catch {
    throw new ChatFileRefusal(CHAT_FILE_NOT_ONE);
  }
  return parseChatFile(text);
}
