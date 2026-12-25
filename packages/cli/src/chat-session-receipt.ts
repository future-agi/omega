/**
 * The check that `omega memory erase --verify-receipts` makes of a chat session's erase receipt (chat-session-erasure.ts writes it): the receipt reads as
 * it was written, and the session is still gone from the chat session store. Read only.
 *
 * The answer is whether the session is gone, not whether the erase took place: the receipt holds ids, counts and verdicts, nothing that proves who wrote it
 * and no digest of the words. So a copy of the words under another session is not looked for, and the command says so.
 */
import { access, constants, readdir } from "node:fs/promises";
import path from "node:path";
import {
  CHAT_SESSION_COPY_REASON,
  CHAT_SESSION_DERIVED_HOLDER_REASON,
  CHAT_SESSION_ERASURE_PROTOCOL,
  type ChatSessionErasureReceipt,
  chatSessionReceiptFile,
  storedRows,
} from "./chat-session-erasure.js";
import { CHAT_SESSION_METADATA_KEY } from "./chat/session-controls.js";
import {
  chatSessionStoreV2Root,
  LinkedChatSessionStoreError,
  refuseLinkedChatSessionStore,
} from "./chat/session-store-v2.js";
import {
  TOOL_OUTPUT_DIRECTORY,
  toolOutputSessionDirectory,
} from "./chat/tui/tool-output-artifacts.js";

/** What the check of one receipt found: ids and verdicts, no text. */
export interface ChatSessionReceiptCheck {
  readonly kind: "chat-session";
  /** The receipt's record id and session id. */
  readonly id: string;
  readonly sessionId: string;
  /** The receipt's fields contradict each other, or its file does not have its record's name. */
  readonly receiptChanged: boolean;
  /** The receipt reads `verified: false`: its erase left something. */
  readonly receiptUnverified: boolean;
  /** The store could be read as a whole; without that nothing can be said. */
  readonly storeRead: boolean;
  /** A file of the store holds the record again. */
  readonly idPresent: boolean;
  /** Long tool output of the session is saved in the store, and no session there has its id. */
  readonly savedOutputPresent: boolean;
  readonly verified: boolean;
}

const FIELDS: ReadonlySet<string> = new Set([
  "kind",
  "protocol",
  "sessionId",
  "recordId",
  "turnsRemoved",
  "erased",
  "loads",
  "heldBy",
  "heldReason",
  "verified",
  "reason",
  "requestedBy",
  "erasedAt",
]);

/** The receipt in `body`, or undefined when it is not one as the erase writes it: every field, each of its kind, and no other. */
export function chatSessionReceiptIn(body: unknown): ChatSessionErasureReceipt | undefined {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return undefined;
  const fields = new Map<string, unknown>(Object.entries(body));
  if ([...fields.keys()].some((name) => !FIELDS.has(name))) return undefined;
  const turns = fields.get("turnsRemoved");
  const heldBy = fields.get("heldBy");
  const erasedAt = fields.get("erasedAt");
  const whole =
    fields.get("kind") === "chat-session" &&
    fields.get("protocol") === CHAT_SESSION_ERASURE_PROTOCOL &&
    ["sessionId", "recordId", "reason", "requestedBy"].every(
      (name) => typeof fields.get(name) === "string",
    ) &&
    fields.get("recordId") !== "" &&
    ["erased", "loads", "verified"].every((name) => typeof fields.get(name) === "boolean") &&
    Number.isSafeInteger(turns) &&
    Number(turns) >= 0 &&
    Array.isArray(heldBy) &&
    heldBy.every((holder) => typeof holder === "string") &&
    (!fields.has("heldReason") ||
      fields.get("heldReason") === CHAT_SESSION_DERIVED_HOLDER_REASON ||
      fields.get("heldReason") === CHAT_SESSION_COPY_REASON) &&
    typeof erasedAt === "string" &&
    !Number.isNaN(Date.parse(erasedAt)) &&
    new Date(erasedAt).toISOString() === erasedAt;
  return whole ? (body as ChatSessionErasureReceipt) : undefined;
}

/** Checks the receipt that lies in `file` (a name) against the chat session store at `storePath`. */
export async function recheckChatSessionReceipt(
  storePath: string,
  file: string,
  receipt: ChatSessionErasureReceipt,
): Promise<ChatSessionReceiptCheck> {
  const { recordId: id, sessionId } = receipt;
  const clean =
    receipt.erased &&
    !receipt.loads &&
    receipt.heldBy.length === 0 &&
    receipt.heldReason === undefined;
  const receiptChanged =
    receipt.verified !== clean || path.basename(chatSessionReceiptFile("", id)) !== file;
  const root = chatSessionStoreV2Root(storePath);
  const storeRead = await canRead(storePath, root);
  const stored = storeRead ? await storedRows(storePath) : undefined;
  const idPresent =
    stored !== undefined &&
    (stored.indexed.has(id) ||
      stored.records.some((row) => row.id === id) ||
      stored.other.some((other) => other.text.includes(id)));
  const savedOutputPresent =
    stored !== undefined &&
    sessionId !== "" &&
    !stored.records.some((row) => row.metadata?.[CHAT_SESSION_METADATA_KEY] === sessionId) &&
    (await exists(toolOutputSessionDirectory(path.join(root, TOOL_OUTPUT_DIRECTORY), sessionId)));
  return {
    kind: "chat-session",
    id,
    sessionId,
    receiptChanged,
    receiptUnverified: !receipt.verified,
    storeRead,
    idPresent,
    savedOutputPresent,
    verified: receipt.verified && !receiptChanged && storeRead && !idPresent && !savedOutputPresent,
  };
}

/** Whether there is a store and every file of it can be read: a file that cannot could hold the session. A link in it leads to another store. */
async function canRead(storePath: string, root: string): Promise<boolean> {
  try {
    await refuseLinkedChatSessionStore(root);
    const files = (await exists(storePath)) ? [storePath] : [];
    let folders = 0;
    for (const folder of [root, path.join(root, "records")]) {
      if (!(await exists(folder))) continue;
      folders += 1;
      for (const entry of await readdir(folder, { withFileTypes: true }))
        if (entry.isFile()) files.push(path.join(folder, entry.name));
    }
    for (const file of files) await access(file, constants.R_OK);
    return folders > 0 || files.length > 0;
  } catch (error) {
    if (error instanceof LinkedChatSessionStoreError) return false;
    if ((error as NodeJS.ErrnoException).code !== undefined) return false;
    throw error;
  }
}

/** Whether something is, or may be, at `file`. */
async function exists(file: string): Promise<boolean> {
  try {
    await access(file, constants.F_OK);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}
