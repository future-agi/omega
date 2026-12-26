/**
 * `omega memory erase`: erase one user's records as one set from the command line.
 *
 * The selection is the administrator's read of a single-org store (how-to/memory/erase-a-users-data.md): every record whose
 * `ownerId` is `--user` (aliases `--owner-id`, `--user-id`), OR whose `workspaceId` is `--workspace-id`, OR whose `sessionId` is
 * one of `--sessions a,b` (or a repeated `--session-id`) and that names no other owner and no other workspace (a session id is
 * not unique across users, so a session selects only the records it does not attribute to someone else); `--org-id`, when
 * given, keeps only the records of that org. `--user`
 * matches `ownerId` only: `omega chat` writes a remembered fact with the chat project as its `workspaceId` and no owner, so a
 * chat project is `--workspace-id <project>`.
 *
 * The selected ids go to ONE `verifiablyDeleteMemories` call, so a byte-identical copy held by another record of the same
 * request verifies after the whole set is erased, while a copy held by a record outside the request keeps its
 * receipt at `verified: false` ('s keyed copy rule). Every receipt is written to `<receipt-dir>/<recordId>.json`.
 *
 * a receipt that reads `verified: false` after that call is re-checked ONCE in the same command, after the whole set
 * is erased (the documented re-run, examples/demos/memory-journey/erase-user.mjs `rerun`): `verifiablyDeleteMemory` runs again on
 * its id. A copy the set held in another form (a turn that holds a remembered fact inside its text) is gone by then, so the
 * re-check verifies, and its receipt (marked `recheck: true`) replaces the first. The re-check counts as verified only when the
 * first pass failed only on held text (the audit-residual reason), the verify passes, AND no live record holds the erased text in
 * its content or a tag (the same text anywhere, or a text that holds it in the same workspace or owner) and no parked record sits
 * in that workspace or owner; a record that holds it is named by id on screen, and the first receipt is kept. a record counts only when the erasure could own it or it derives from the erased record (fi-security ruling 2026-11-30).
 *
 * Line 1 names the matched records by kind, from the fields `omega chat` writes (no record text): chat turns, remembered facts,
 * summaries, learned conventions and other (memoryEraseRecordKind); a selection of only unknown kinds keeps the plain line.
 *
 * The original file an ingest saved in `.omega/media-vault` is erased with the last memory that uses it (memory-erase-media.ts). A
 * file that stays is named, and the receipts of its records read `verified: false`.
 *
 * The screen is value-free: ids, the keyed digest prefix, counts and verdicts; no record's text.
 *
 * No existence oracle (refusal spec r3): an empty selection gives one neutral answer, MEMORY_ERASE_NO_RECORDS with the same cause
 * whether the named user or workspace has records elsewhere (another org) or none at all.
 *
 * Exit codes: 0 at least one record matched and every receipt verified; 1 no record matched (MEMORY_ERASE_NO_RECORDS) or a
 * thrown failure; 2 a usage refusal (no selector, an unknown flag); 3 erased with at least one receipt verified=false after the
 * re-check (a result, not a refusal).
 */
import { omegaDocsUrl } from "./docs-urls.js";
import { constants, existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { access, chmod, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  FileMemoryStore,
  memoryDeletionReceiptToJson, memoryFileUseDuringErase,
  summarizeMemoryDeletionReceipt,
  verifiablyDeleteMemories,
  verifiablyDeleteMemory,
  type JsonObject, type MemoryDeletionReceipt,
  type MemoryRecord
} from "@omega/core";
import { eraseMediaFiles, type ErasedMediaFile } from "./memory-erase-media.js"; import type { ChatFilesPlace, ForgottenFiles } from "./chat/forget-original-files.js"; import type { MemoryStore } from "@omega/core";
import { MEMORY_ERASE_USAGE } from "./memory-erase-usage.js";
import { maskEchoedValue } from "./environment-variable-name.js";
import { parseStrictFlags, refuseStrictFlags, type StrictFlagTable } from "./strict-flags.js"; import { ownField } from "./own-fields.js";

interface MemoryEraseIo {
  readonly stdout: { write(chunk: string): unknown; readonly isTTY?: boolean | undefined }; readonly stderr?: { write(chunk: string): unknown };
}

/** The flags `omega memory erase` reads; any other is refused (exit 2). No --tenancy, --all-tenants or --no-cascade. */
export const MEMORY_ERASE_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega memory erase",
  valueFlags: Object.freeze([
    "--user", "--owner-id", "--user-id", "--workspace-id", "--sessions", "--session-id", "--org-id",
    "--store", "--receipt-dir", "--reason", "--requested-by", "--session-store"
  ]),
  booleanFlags: Object.freeze(["--dry-run", "--verbose", "--json", "--help", "-h", "--blocks", "--verify-receipts", "--transcripts"])
});

const DEFAULT_STORE = ".omega/memory.json";
const CHAT_STORE = ".omega/chat-memory.json";
const DEFAULT_RECEIPT_DIR = ".omega/erase-receipts";
const DEFAULT_REASON = "erasure request";
/** Receipt lines shown before the count of the rest, unless --verbose. */
const SHOWN = 3;
/** Unverified receipt lines shown beyond the first SHOWN, unless --verbose. */
const SHOWN_UNVERIFIED = 5;
const ERASE_EXIT_UNVERIFIED = 3;
/** The value flags that name one value each; `--sessions` and `--session-id` are lists. Aliases of one field share a row. */
const SINGLE_VALUE_FIELDS: ReadonlyArray<readonly string[]> = Object.freeze([
  ["--user", "--owner-id", "--user-id"], ["--workspace-id"], ["--org-id"], ["--store"], ["--receipt-dir"], ["--reason"], ["--requested-by"], ["--session-store"]
]);

/** The selection an erase reads, as given. */
export interface MemoryEraseSelection {
  readonly ownerId?: string;
  readonly workspaceId?: string;
  readonly sessionIds?: readonly string[];
  readonly orgId?: string;
}

/**
 * A refusal in the RL envelope shape (refusal spec r3): a kind, a MEMORY_ code, a one-sentence cause, the next step, the docs
 * page and whether a retry as typed can pass. A local stand-in for Core's `refusal()` constructor, which is not at this base;
 * swap this helper for that constructor when it lands. Every part of `cause` the caller typed is scrubbed (secret shapes and
 * known key values masked, terminal control sequences removed); `next` interpolates nothing.
 */
export interface MemoryEraseRefusal {
  readonly kind: "input";
  readonly code: "MEMORY_ERASE_NO_SELECTOR" | "MEMORY_ERASE_FLAG_REFUSED" | "MEMORY_ERASE_NO_RECORDS" | "MEMORY_ERASE_RECEIPT_DIR" | "MEMORY_ERASE_STORE" | "MEMORY_ERASE_TRAJECTORIES" | "MEMORY_ERASE_SCHEDULED_TASKS";
  readonly cause: string;
  readonly next: string;
  readonly docs: string;
  readonly retryable: false;
}

const MEMORY_ERASE_DOCS = "https://docs.futureagi.com/docs/omega/memory/cli";

function memoryEraseRefusal(code: MemoryEraseRefusal["code"], cause: string, next: string): MemoryEraseRefusal {
  return { kind: "input", code, cause, next, docs: MEMORY_ERASE_DOCS, retryable: false };
}

/**
 * A value the caller typed, as a line may show it: secret shapes and known key values masked, control and escape sequences
 * removed, and the home directory shown as `~`.
 */
function shown(value: string): string {
  return maskEchoedValue(homeAsTilde(value.replace(TERMINAL_CONTROL, "")));
}
function homeAsTilde(value: string): string {
  const home = homedir();
  return home.length > 1 ? value.split(home).join("~") : value;
}
// ESC/CSI/OSC sequences, then any other C0 or C1 control character.
const TERMINAL_CONTROL = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-_]|[\u0000-\u001f\u007f-\u009f]/gu;

/**
 * Prints `refusal` (stderr: the cause, then `Next: <next>`; `--json`: `{ refusal }` on stdout, with no `error` and no failed
 * status: a refusal is an outcome, not an error) and returns `exit`: 2 for a usage refusal, 1 for an empty selection.
 */
function refuse(io: MemoryEraseIo, json: boolean, refusal: MemoryEraseRefusal, exit: 1 | 2): number {
  if (json) io.stdout.write(`${JSON.stringify({ refusal }, null, 2)}\n`);
  else process.stderr.write(`${refusal.cause}\nNext: ${refusal.next}\n`);
  return exit;
}

export async function memoryEraseCommand(rawArgs: readonly string[], io: MemoryEraseIo): Promise<number> {
  const json = rawArgs.includes("--json"); // read before the parse, so a refused command line under --json still answers in JSON
  const parsed = parseStrictFlags(rawArgs, MEMORY_ERASE_FLAG_TABLE);
  // An unknown flag, a missing value or a value on a switch: the shared strict-flag refusal (exit 2), as every
  // `omega memory` command prints it; nothing is read or erased.
  if (!parsed.ok) return refuseStrictFlags(io.stdout, json, parsed);
  // One pass over the parsed tokens: each value flag with its value, each switch, and anything else (a positional word, or `--`).
  const values: Array<readonly [string, string]> = [], switches = new Set<string>();
  let stray = false;
  for (let index = 0; index < parsed.args.length; index += 1) {
    const token = parsed.args[index]!;
    if (MEMORY_ERASE_FLAG_TABLE.valueFlags.includes(token)) values.push([token, parsed.args[(index += 1)]!]);
    else if (MEMORY_ERASE_FLAG_TABLE.booleanFlags.includes(token)) switches.add(token);
    else stray = true;
  }
  if (switches.has("--help") || switches.has("-h")) {
    io.stdout.write(`${MEMORY_ERASE_USAGE}\n`);
    return 0;
  }
  if (stray) {
    return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_FLAG_REFUSED", "omega memory erase takes no positional argument. Nothing was erased.", "Name the records with --user, --workspace-id or --sessions."), 2);
  }
  // A field given twice with two different values is refused, not read as the last one: an erase cannot be undone.
  for (const field of SINGLE_VALUE_FIELDS) {
    const given = [...new Set(values.filter(([flag]) => field.includes(flag)).map(([, value]) => value))];
    if (given.length > 1) {
      return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_FLAG_REFUSED", `${field.join(" / ")} is given ${given.length} different values. Nothing was erased.`, "Give each selector and option once."), 2);
    }
  }
  const last = (...flags: string[]): string | undefined => values.filter(([flag]) => flags.includes(flag)).at(-1)?.[1]; if (switches.has("--verify-receipts")) return memoryEraseVerifyReceipts(io, json, values, switches, last); // re-check a receipt folder
  const sessionIds = [...new Set(values.flatMap(([flag, value]) =>
    flag === "--sessions" ? value.split(",").map((part) => part.trim()).filter(Boolean) : flag === "--session-id" ? [value] : []).flatMap((id) => [id, storableSessionName(id)]))]; // a name like a key is saved as its hash
  const ownerId = last("--user", "--owner-id", "--user-id");
  const workspaceId = last("--workspace-id");
  const orgId = last("--org-id");
  const selection: MemoryEraseSelection = {
    ...(ownerId !== undefined ? { ownerId } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(sessionIds.length > 0 ? { sessionIds } : {}),
    ...(orgId !== undefined ? { orgId } : {})
  };
  if (ownerId === undefined && workspaceId === undefined && sessionIds.length === 0) {
    return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_NO_SELECTOR", "omega memory erase needs a selector: --user, --workspace-id or --sessions. Nothing was erased.", "Name the records, for example omega memory erase --user <id> --sessions a,b, or --workspace-id <project> for an omega chat project."), 2);
  } if (switches.has("--transcripts") && orgId !== undefined) return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_FLAG_REFUSED", "--org-id does not narrow a saved chat session, which carries no org, so --transcripts cannot keep to that org. Nothing was erased.", "Run the erase with --transcripts and without --org-id, or with --org-id and without --transcripts."), 2);
  const receiptDir = last("--receipt-dir") ?? DEFAULT_RECEIPT_DIR;
  const dryRun = switches.has("--dry-run");
  const verbose = switches.has("--verbose");
  const words = selectionWords(selection);
  const sessions = new Set(sessionIds);
  const withBlocks = switches.has("--blocks");
  const targets: EraseTarget[] = [];
  const opened = await openEraseStores(last("--store")), leftStores = opened.filter(({ left }) => left !== undefined), memoryLeft = leftStores.flatMap(({ left }) => left ?? []); for (const { storePath, store } of opened.filter(({ left }) => left === undefined)) {
    const matching = (await store.list()).filter((record) => memoryEraseSelects(record, selection, sessions));
    const matchingBlocks = withBlocks ? (await store.listBlocks()).filter((block) => memoryEraseSelectsBlock(block, selection)) : [];
    targets.push({ storePath, store, records: matching, blocks: matchingBlocks });
  }
  const matched = targets.filter((target) => target.records.length > 0 || target.blocks.length > 0);
  const storeNames = targets.length === 0 ? "the memory of this project" : (matched.length > 0 ? matched : targets).map((target) => shown(path.basename(target.storePath))).join(matched.length > 0 ? " and " : " or ");
  const storeBody = { store: (matched[0] ?? targets[0] ?? opened[0]!).storePath, ...(targets.length > 1 ? { stores: targets.map((target) => target.storePath) } : {}), ...(memoryLeft.length > 0 ? { memoryLeft } : {}) };
  const records = targets.flatMap((target) => target.records); const blocks = targets.flatMap((target) => target.blocks); const transcripts = await selectTranscripts(switches, last("--session-store"), selection); // --blocks, --transcripts
  if (typeof transcripts === "string") return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_STORE", `The ${transcripts} Nothing was erased.`, "Look at where the link leads, remove it, then run the erase again."), 1);
  const copies0 = await copiesHere(), copyLeft = await eraseCopyLeft(copies0, last("--store"), last("--session-store"), transcripts, (record) => memoryEraseSelects(record, selection, sessions));
  const storePaths = [...opened.map(({ storePath }) => storePath), ...copies0.folders.map((copy) => path.join(copy, path.basename(CHAT_STORE)))];
  const tasks = transcripts !== undefined ? await selectScheduledTasks(ownerId, storePaths) : undefined;
  // A --store that is not there, with no session or task that matches, is a wrong folder or a typing error: nothing of the user is erased.
  const noted = await selectNotedSessions(selection, transcripts, storePaths), unknownStore = !opened.some(({ storePath }) => existsSync(storePath)) && (transcripts?.records.length ?? 0) === 0 && noted.sessions.length + noted.unread.length === 0 && (tasks === undefined || "unreadable" in tasks || tasks.count === 0);
  const trajectories = unknownStore ? undefined : await selectPastTurns(selection, transcripts, noted, storePaths, transcripts === undefined && records.length + blocks.length > 0);
  if (trajectories !== undefined && "unreadable" in trajectories) return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_TRAJECTORIES", `The records of past turns in ${shown(trajectories.unreadable)} cannot be read (${trajectories.code}). Nothing was erased.`, "Repair or move that file, then erase again."), 1);
  if (tasks !== undefined && "unreadable" in tasks) return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_SCHEDULED_TASKS", `The scheduled tasks in ${shown(tasks.unreadable)} cannot be read (${tasks.code}). Nothing was erased.`, "Repair or move that file, then erase again."), 1);
  if (records.length === 0 && blocks.length === 0 && (transcripts?.records.length ?? 0) === 0 && (trajectories?.rows ?? 0) === 0 && (tasks?.count ?? 0) === 0) {
    const unread = await unreadChatFiles(transcripts);
    if (unread.length > 0) return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_STORE", `The saved chat sessions could not all be read (${unread.map(shown).join(", ")}), so it is not known which of them match. Nothing was erased.`, "Check who may read the files of the session store, then run the erase again."), 1);
    return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_NO_RECORDS", `0 records erased: no record in ${storeNames}${transcripts !== undefined ? ` and no chat session in ${shown(path.basename(transcripts.storePath))}` : ""} matches (${words}).${leftLines(transcripts, memoryLeft).map((line) => ` ${line}`).join("")}${(transcripts?.masked ?? 0) > 0 ? ` ${transcriptWords(transcripts!.masked)} saved under a masked user name may be this user's.` : ""}${(trajectories?.masked ?? 0) > 0 ? ` ${maskedTrajectoryWords(trajectories!.masked)} may be this user's.` : ""}${[...await pastTurnsOfUserLeft(selection, storePaths, unknownStore), ...(sessionIds.length > 0 ? brainLeftWords((await selectBrainTraces([], undefined, sessionIds)).found) : []), ...(await sessionTrajectoriesLeft(transcripts, noted, storePaths, workspaceId === undefined)).words, ...scheduledTasksLeft(tasks), ...chatsElsewhereWords(transcripts), ...copyLeft.words].map((left) => ` Not erased: ${left}.`).join("")}${copyLeft.brought.map((line) => ` ${line}.`).join("")}`, "Check the selector and --store; an omega chat project is --workspace-id <project>."), 1);
  }
  const ids = records.map((record) => record.id), brain = await selectBrainTraces(records, transcripts, sessionIds), storeHint = transcripts === undefined && records.length === 0 && blocks.length === 0 ? [`no record matches in ${storeNames}, only records of past turns: check the selector and --store${last("--store") !== undefined ? "; omega chat keeps its records in .omega/chat-memory.json" : ""}`] : [], storeHintBody = storeHint.length > 0 ? { hint: storeHint[0]! } : {};
  const header = transcripts === undefined
    ? `erase: ${ids.length} record${ids.length === 1 ? "" : "s"}${withBlocks ? ` and ${blocks.length} block${blocks.length === 1 ? "" : "s"}` : ""} match (${words}) in ${storeNames}${memoryEraseKindWords(records)}`
    : `erase: ${ids.length} record${ids.length === 1 ? "" : "s"}${withBlocks ? `, ${blocks.length} block${blocks.length === 1 ? "" : "s"}` : ""} and ${transcriptWords(transcripts.records.length)} match (${words}) in ${storeNames} and ${shown(path.basename(transcripts.storePath))}${memoryEraseKindWords(records)}`;
  if (dryRun) {
    const shown = verbose ? ids : ids.slice(0, SHOWN);
    const media = await eraseSelectedMedia(targets, last("--store"), true, leftStores), unreadChats = await unreadChatFiles(transcripts);
    output(io, json, { ...storeBody, selection, dryRun: true, matched: ids.length, erased: 0, verified: 0, receiptDir, receipts: [], ...mediaBody(media), ...(withBlocks ? { blocksMatched: blocks.length, blocksErased: 0, blocksVerified: 0, blockReceipts: [] } : {}), ...(transcripts !== undefined ? transcriptsBody(transcripts, []) : {}), ...trajectoriesBody(trajectories, 0), ...brainTracesBody(brain.found, 0), ...storeHintBody, ...scheduledTasksBody(tasks, 0), ...copyLeft.body, ...unreadChatFilesBody(unreadChats) }, [
      header,
      ...shown.map((id) => `  ${id}`), ...moreLine(ids.length - shown.length), ...(verbose ? blocks : blocks.slice(0, SHOWN)).map((block) => `  ${block.id}`), ...moreLine(verbose ? 0 : blocks.length - SHOWN),
      ...(transcripts?.matches ?? []).map((match) => `  ${transcripts!.module.chatSessionMatchLine(match, shownValue)}`), ...transcriptOutputLines(transcripts, verbose), ...mediaLines(media, verbose),
      ...(trajectories === undefined || trajectories.rows === 0 ? [] : [`  ${trajectoryWords(trajectories.rows)} (records of past turns)`]), ...((trajectories?.masked ?? 0) > 0 ? [`  not in the erase: ${maskedTrajectoryWords(trajectories!.masked)}, which may be this user's`] : []), ...(trajectories?.unread ?? []).map((unread) => `  the records of past turns in ${shownValue(unread.file)} cannot be read (${unread.code})`), ...pastTurnsInDoubt(trajectories).map((words) => `  not in the erase: ${words}`), ...(brain.found.matched === 0 ? [] : [`  ${brainEntryWords(brain.found.matched)}`]), ...brainLeftWords(brain.found).map((words) => `  not in the erase: ${words}`), ...(tasks === undefined || tasks.count === 0 ? [] : [`  ${scheduledTaskWords(tasks.count)}`]), ...storeHint, ...leftLines(transcripts, memoryLeft), ...namedProjectsLines(io, json, transcripts), ...[...scheduledTasksLeft(tasks), ...chatsElsewhereWords(transcripts), ...copyLeft.words, ...unreadChatFileWords(unreadChats.filter((file) => !isChatList(file)))].map((left) => `  not in the erase: ${left}`), ...unreadChats.filter(isChatList).map((file) => `  ${shownValue(file)} cannot be read: the erase writes the list of the chats anew from the saved chats`), ...copyLeft.brought, "nothing erased (--dry-run)"
    ]);
    return 0;
  }
  const reason = last("--reason") ?? DEFAULT_REASON; for (const target of matched) requireWritableMemory(target.store); // before the first receipt: a file that is only read keeps its records
  const requestedBy = last("--requested-by") ?? requestedByDefault(selection);
  // The receipt folder is made and checked BEFORE anything is erased, so a folder that cannot take the receipts erases nothing.
  const receiptFile = receiptFileNames(receiptDir);
  const unsafe = ids.find((id) => path.basename(id) !== id || id === "." || id === ".." || path.dirname(path.resolve(path.join(receiptDir, `${id}.json`))) !== path.resolve(receiptDir));
  if (unsafe !== undefined) {
    return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_RECEIPT_DIR", "A selected record id is not a plain file name, so its receipt cannot be written inside the receipt folder. Nothing was erased.", "Erase that record with omega memory delete <id> --erase."), 1);
  }
  try {
    await mkdir(receiptDir, { recursive: true });
    await access(receiptDir, constants.W_OK);
  } catch {
    return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_RECEIPT_DIR", `The receipt folder ${shown(receiptDir)} cannot be created or written. Nothing was erased.`, "Pass --receipt-dir with a folder this user can write."), 1);
  }
  const firstPasses = new Map<EraseTarget, Awaited<ReturnType<typeof verifiablyDeleteMemories>>>(); const blockReceipts: MemoryBlockErasureReceipt[] = [];
  for (const target of targets) {
    firstPasses.set(target, target.records.length > 0 ? await verifiablyDeleteMemories(target.store, target.records.map((record) => record.id), { reason, requestedBy }) : []);
  }
  for (const target of targets) blockReceipts.push(...await eraseSelectedBlocks(target.store, target.blocks, receiptFile, { reason, requestedBy }));
  const turns = trajectories?.erase(), trajectoriesErased = turns?.rows ?? 0, turnsLeft = await sessionTrajectoriesLeft(transcripts, noted, storePaths, workspaceId === undefined), pastTurnsLeft = turnsLeft.words, unsentNames = transcripts === undefined ? [] : (await sessionsOf(transcripts)).map(({ sessionId }) => sessionId); await turnsLeft.note(); // before the sessions go, which say whose the turns are
  const unreadBefore = await unreadChatFiles(transcripts), sessionReceipts = transcripts !== undefined ? await eraseTranscripts(transcripts, receiptDir, { reason, requestedBy }, copyLeft.chats) : [], plans = tasks?.erase(), tasksErased = plans?.count ?? 0, servers = await pastTurnServers(storePaths);
  // each receipt that read verified=false is re-checked once, after the whole set is erased. A copy that another of the
  // stores still holds makes a receipt read verified=false too, so "verified" means gone from every store of this erase.
  const left = new Map(targets.length > 1 ? await Promise.all(targets.map(async (target) => [target, await target.store.list(undefined, { allTenants: true })] as const)) : []);
  const results = [];
  for (const target of targets) {
    const elsewhere = targets.flatMap((other) => (other === target ? [] : left.get(other) ?? []));
    const recheck = await recheckUnverified(target.store, target.records, firstPasses.get(target)!, { reason, requestedBy }, elsewhere);
    results.push({ recheck, storePath: target.storePath, receipts: firstPasses.get(target)!.map((first) => ({ first, recheck, receipt: recheck.verified.get(first.recordId) ?? heldElsewhereReceipt(first, recheck) })) });
  }
  // The original files of the erased records: a file that stays keeps the receipts of its records at verified=false.
  const media = await eraseSelectedMedia(targets, last("--store"), false, leftStores);
  const keptFiles = new Set(media.filter((file) => !file.erased).flatMap((file) => file.recordIds)), copies = await eraseBrainCopiesHere(records), brainAfter = await brain.eraseNotes(), brainErased = brainAfter.erased, backups = backupCopiesLeft(records), kept = new Set([...keptFiles, ...copies.kept, ...backups.kept, ...(copyLeft.memory ? ids : [])]);
  for (const line of backups.lines) (io.stderr ?? process.stderr).write(`${line}\n`);
  const unreadChats = await unreadChatFiles(transcripts), renewed = unreadBefore.filter((file) => isChatList(file) && !unreadChats.includes(file) && existsSync(file)); const entries = results.flatMap((result) => result.receipts).map((entry) => (kept.has(entry.receipt.recordId) ? { ...entry, receipt: { ...entry.receipt, verified: false } } : entry));
  const firstPass = entries.map((entry) => entry.first);
  const receipts = entries.map((entry) => entry.receipt);
  const receiptJson = entries.map(({ receipt, recheck }) => ({
    ...memoryDeletionReceiptToJson(receipt), ...(recheck.verified.has(receipt.recordId) ? { recheck: true } : {}), ...mediaBody(media.filter((file) => file.recordIds.includes(receipt.recordId))), ...brainCopiesBody(copies, receipt.recordId), ...backupCopiesBody(backups, receipt.recordId)
  }));
  for (const [index, receipt] of receiptJson.entries()) {
    const file = receiptFile(entries[index]!.receipt.recordId);
    await writeFile(file, `${JSON.stringify(receipt, null, 2)}\n`, { encoding: "utf8", mode: 0o644 });
    await chmod(file, 0o644);
  }
  const erased = firstPass.filter((receipt) => receipt.deleted).length;
  const verified = receipts.filter((receipt) => receipt.verified).length;
  const shownDir = `${shown(receiptDir).replace(/\/+$/u, "")}/`;
  let unverifiedShown = 0;
  const lines = entries.flatMap(({ first, receipt, recheck }, index) => {
    const show = verbose || index < SHOWN || (!receipt.verified && unverifiedShown++ < SHOWN_UNVERIFIED);
    if (!show) return [];
    return [recheck.verified.has(receipt.recordId) ? `  ${recheckedLine(first, receipt.verified)}` : `  ${summarizeMemoryDeletionReceipt(receipt)}`];
  });
  const held = receipts.length - lines.length;
  const checked = results.reduce((sum, { recheck }) => sum + recheck.checked, 0), recheckVerified = results.reduce((sum, { recheck }) => sum + recheck.verified.size, 0);
  const recheckBody = checked > 0
    ? { recheck: { checked, verified: recheckVerified, heldBy: Object.fromEntries(results.flatMap(({ recheck }) => [...recheck.heldBy])) as JsonObject, ...(results.some(({ recheck }) => recheck.parked.size > 0) ? { parked: [...new Set(results.flatMap(({ recheck }) => [...recheck.parked]))] } : {}) } }
    : {};
  const typedModule = await import("./chat/typed-lines-left.js"), typed = { lines: typedModule.typedLinesLeft(records.map(({ content }) => content)), unclear: sessionReceipts[0]?.promptsUnattributed ?? 0, unsent: typedModule.unsentMessagesOf(unsentNames) }; const turnModule = await import("./chat/trajectory-erasure.js"), turnFiles = turnModule.turnFilesLeft(turns?.failed ?? []), damagedTurns = turnFiles.flatMap(({ lines = [] }) => lines).length, { damagedLineWords } = await import("./chat/damaged-lines.js");
  output(io, json, { ...storeBody, selection, dryRun: false, matched: ids.length, erased, verified, receiptDir, receipts: receiptJson, ...typedModule.typedWordsLeftFields(typed), ...mediaBody(media), ...brainCopiesBody(copies), ...backupCopiesBody(backups), ...recheckBody, ...(withBlocks ? { blocksMatched: blocks.length, blocksErased: blockReceipts.filter((receipt) => receipt.found).length, blocksVerified: blockReceipts.filter((receipt) => receipt.verified).length, blockReceipts } : {}), ...(transcripts !== undefined ? transcriptsBody(transcripts, sessionReceipts) : {}), ...trajectoriesBody(trajectories, trajectoriesErased, turns?.masked, turnFiles), ...(turnsLeft.count > 0 ? { trajectoriesLeft: turnsLeft.count, trajectoriesLeftIn: [...turnsLeft.files] } : {}), ...brainTracesBody(brainAfter, brainErased, brain.found.matched), ...storeHintBody, ...(servers.length > 0 ? { trajectoryServers: servers } : {}), ...scheduledTasksBody(tasks, tasksErased), ...copyLeft.body, ...unreadChatFilesBody(unreadChats), ...(renewed.length > 0 ? { chatListsRenewed: renewed } : {}) }, [
    header,
    ...lines, ...blockReceipts.map((receipt, index) => `  ${summarizeMemoryBlockErasure(receipt, blocks[index])}`),
    ...sessionReceipts.map((receipt) => `  ${transcripts!.module.summarizeChatSessionErasure(receipt, shownValue)}`), ...(transcripts?.module.chatSessionPromptLines(sessionReceipts, shown(tuiInputHistoryFilePath())) ?? []).map((line) => `  ${line}`), ...renewed.map((file) => `  ${shown(file)} could not be read: the list of the chats is written anew from the saved chats`),
    ...(held > 0 ? [`  … ${held} more receipts in ${shownDir}`] : []),
    ...(trajectoriesErased > 0 ? [`  ${trajectoryWords(trajectoriesErased)} (records of past turns) erased`] : []), ...turnFiles.flatMap((failure) => failure.lines !== undefined ? damagedLineWords(failure, shown).map((words) => `  past turns: ${words}`) : [`  the records of past turns in ${shown(failure.file)} could not be erased (${failure.code}): run this erase again when the file can be changed`]), ...pastTurnsInDoubt(trajectories).map((words) => `  not erased: ${words}`), ...(brainErased > 0 ? [`  ${brainEntryWords(brainErased)} erased`] : []), ...(tasksErased > 0 ? [`  ${scheduledTaskWords(tasksErased)} erased`] : []), ...(plans?.failed ?? []).map((failure) => `  the scheduled tasks in ${shown(failure.file)} could not be erased (${failure.code})`),
    ...(checked > 0 ? [`re-checked ${checked} receipt(s) after the set: ${recheckVerified} verified`] : []),
    ...entries.filter(({ first, recheck }) => recheck.unverified.includes(first.recordId)).map(({ first, recheck }) => `  ${heldByLine(first.recordId, recheck, first)}`),
    ...mediaLines(media, verbose), ...copies.lines,
    `${erased} erased, ${verified} verified${servers.length + brainLeftWords(brainAfter, true).length > 0 ? " (memory records)" : ""} · ${withBlocks ? blockCountWords(blockReceipts) : ""}${transcripts !== undefined ? transcripts.module.chatSessionCountWords(sessionReceipts) : ""}${receipts.length + blockReceipts.length + sessionReceipts.length} receipts in ${shownDir}`,
    ...results.flatMap((result) => unverifiedHints(result.receipts.map((entry) => entry.receipt), result.recheck, result.storePath)), // one line per cause, from each receipt's own cause; nothing about another owner's records
    ...(keptFiles.size > 0 ? [`${keptFiles.size} receipt(s) read ${KEPT_FILE_HINT}`] : []), ...(copies.kept.size > 0 ? [`${copies.kept.size} receipt(s) read ${KEPT_COPY_HINT}`] : []), ...(copyLeft.memory || copyLeft.chats ? ["verified=false: a copy that /state move made, named below, is not known to be clean"] : []), ...copyLeft.brought,
    ...storeHint, ...leftLines(transcripts, memoryLeft), ...namedProjectsLines(io, json, transcripts), notErasedHereLine(withBlocks, transcripts !== undefined, keptFiles.size > 0, [...(leftStores.some(({ storePath }) => existsSync(storePath)) ? ["the memory behind that link"] : []), ...(transcripts?.left !== undefined ? ["the saved chats behind that link"] : []), ...chatsElsewhereWords(transcripts), ...copyLeft.words, ...unreadChatFileWords(unreadChats), ...(turnFiles.some(({ lines }) => lines === undefined) && !pastTurnsLeft.some((left) => left.includes("cannot be read")) ? ["records of past turns"] : []), ...(damagedTurns > 0 ? [`${damagedTurns === 1 ? "a damaged line" : "damaged lines"} in the records of past turns`] : []), ...((transcripts?.masked ?? 0) > 0 ? [`${transcriptWords(transcripts!.masked)} saved under a masked user name, which may be this user's`] : []), ...((turns?.masked ?? 0) > 0 ? [`${maskedTrajectoryWords(turns!.masked)}, which may be this user's`] : []), ...pastTurnsLeft, ...typedModule.typedWordsLeftParts(typed, shown), ...await sessionCopiesLeft(transcripts), ...await pastTurnsOfUserLeft(selection, storePaths), ...brainLeftWords(brainAfter, true), ...serverCopyWords(servers), ...((plans?.failed.length ?? 0) > 0 ? ["scheduled tasks"] : []), ...scheduledTasksLeft(tasks), ...((tasks?.others ?? 0) > 0 ? [`${scheduledTaskWords(tasks!.others)} of this folder`] : [])])
  ]);
  return verified === receipts.length && blockReceipts.every((receipt) => receipt.verified) && (transcripts === undefined || transcripts.module.chatSessionsFullyErased(sessionReceipts)) && !turnFiles.some(turnModule.mayHoldErased) && pastTurnsInDoubt(trajectories).length === 0 && (transcripts?.stateFolderUnknown === undefined || transcripts.isNamed) && brainAfter.failed.length === 0 && brainAfter.matched === 0 && (plans?.failed.length ?? 0) === 0 && !copyLeft.memory && !copyLeft.chats && unreadChats.length === 0 ? 0 : ERASE_EXIT_UNVERIFIED;
}

/** What the re-check after the set found: the ids it re-checked, the receipts that verified, and the live records holding a copy. */
interface MemoryEraseRecheck {
  readonly checked: number;
  /** recordId -> the re-check receipt, for each re-check that verified with no live record holding the erased text. */
  readonly verified: ReadonlyMap<string, Awaited<ReturnType<typeof verifiablyDeleteMemory>>>;
  /** The re-checked ids that still read verified=false, in receipt order. */
  readonly unverified: readonly string[];
  /** recordId -> the ids of the records that hold its erased text, or may hold it when in `parked` (ids only). Every unverified id has an entry. */
  readonly heldBy: ReadonlyMap<string, readonly string[]>;
  /** The ids in `heldBy` of parked records: they are listed without their text, so each only may hold a copy. */
  readonly parked: ReadonlySet<string>;
  /** The re-checked ids whose first receipt names no other cause, that verified again, and that only a parked record in reach keeps from counting as verified. */
  readonly unconfirmed: ReadonlySet<string>;
  /** the re-checked ids whose erased text only a record derived from them, of another owner, holds; that record is not named here. */
  readonly derived: readonly string[];
}

/** Holder ids shown on one line before the count of the rest. */
const SHOWN_HOLDERS = 3;

/**
 * re-check each receipt of `firstPass` that read verified=false ONCE, after the whole set is erased: the verify of
 * `verifiablyDeleteMemory` runs again on its id. It counts as verified only when that verify passes and no live record holds the
 * erased text: the same text in any record, or a text that holds it in a record of the same workspace or owner. The erased texts
 * are the ones `records` read before the erase; they are compared in memory only and not printed. A receipt that the set erase
 * verified after the whole set is re-checked too when a record that is still there holds the text, and then reads verified=false.
 * `elsewhere` holds the live records of the other stores of this erase: a receipt whose text one of them holds is treated the same.
 */
async function recheckUnverified(
  store: FileMemoryStore,
  records: readonly MemoryRecord[],
  firstPass: Awaited<ReturnType<typeof verifiablyDeleteMemories>>,
  options: { readonly reason: string; readonly requestedBy: string },
  elsewhere: readonly MemoryRecord[] = []
): Promise<MemoryEraseRecheck> {
  const verified = new Map<string, Awaited<ReturnType<typeof verifiablyDeleteMemory>>>();
  const heldBy = new Map<string, readonly string[]>();
  if (elsewhere.length === 0 && firstPass.every((receipt) => receipt.verified && receipt.setErase !== true)) return { checked: 0, verified, unverified: [], heldBy, parked: new Set(), unconfirmed: new Set(), derived: [] };
  const erased = new Map(records.map((record) => [record.id, record]));
  const subjectOf = idsByOwner(records);
  const stillThere = async () => {
    const live = await store.list(undefined, { allTenants: true });
    // A parked (evicted) record is listed without its text, so one in the erased record's workspace or owner counts as a holder.
    const parked = await store.listTombstones({ allTenants: true });
    /** The records that are still there and hold, or may hold, the text of `recordId`; with `others` only those of the other stores. */
    return (recordId: string, others = false) => {
      const target = erased.get(recordId);
      if (target === undefined) return { live: [], parked: [] };
      // (fi-security ruling 2026-11-30): a holder counts only when the erasure could own it or it derives from the subject; a record
      // of another owner with no provenance link is that owner's own data, and nothing about it reaches this erase's output.
      const subject = subjectOf(target);
      return {
        live: [...(others ? [] : live.filter((record) => record.id !== recordId)), ...elsewhere].filter((record) => (couldOwn(record, target) || derivedFrom(record, subject)) && holdsErasedText(record, target)),
        parked: (others ? [] : parked).filter((tombstone) => tombstone.id !== recordId && couldOwn(tombstone, target) && samePlace(tombstone, target)).map((tombstone) => tombstone.id)
      };
    };
  };
  const afterSet = await stillThere();
  const anyAfterSet = (recordId: string, others: boolean) => { const found = afterSet(recordId, others); return found.live.length + found.parked.length > 0; };
  const pending = [...new Set(firstPass.filter((receipt) => !receipt.verified || anyAfterSet(receipt.recordId, receipt.setErase !== true)).map((receipt) => receipt.recordId))];
  const again = new Map<string, Awaited<ReturnType<typeof verifiablyDeleteMemory>>>();
  for (const recordId of pending) again.set(recordId, await verifiablyDeleteMemory(store, recordId, options));
  const holdingOf = pending.length > 0 ? await stillThere() : afterSet;
  const firstOf = new Map(firstPass.map((receipt) => [receipt.recordId, receipt]));
  const derived: string[] = [], parked = new Set<string>(), unconfirmed = new Set<string>();
  for (const recordId of pending) {
    const target = erased.get(recordId), holding = holdingOf(recordId);
    const inReach = holding.live.filter((holder) => couldOwn(holder, target!)).map((holder) => holder.id); // a derived record of another owner holds the receipt and is not named
    if (holding.live.length > inReach.length && (firstOf.get(recordId)!.verified || heldTextSignature(firstOf.get(recordId)!))) derived.push(recordId); // only a receipt that failed on held text alone is put down to a derived record
    if (target !== undefined && heldTextSignature(firstOf.get(recordId)!) && again.get(recordId)!.verified && holding.live.length + holding.parked.length === 0) verified.set(recordId, again.get(recordId)!);
    else {
      heldBy.set(recordId, [...inReach, ...holding.parked]);
      for (const id of holding.parked) parked.add(id);
      const first = firstOf.get(recordId)!; // the second verify passes for an id that is gone: another cause of the first receipt stays the cause
      if ((first.verified || heldTextSignature(first)) && again.get(recordId)!.verified && holding.live.length === 0 && holding.parked.length > 0) unconfirmed.add(recordId);
    }
  }
  return { checked: pending.length, verified, unverified: pending.filter((recordId) => !verified.has(recordId)), heldBy, parked, unconfirmed, derived };
}

/** `first` as it reads after the re-check: verified=false when the set erase had verified it and a record that is still there holds the text. */
function heldElsewhereReceipt(first: Awaited<ReturnType<typeof verifiablyDeleteMemories>>[number], recheck: MemoryEraseRecheck): Awaited<ReturnType<typeof verifiablyDeleteMemory>> {
  if (!first.verified || !recheck.unverified.includes(first.recordId)) return first;
  const { setErase: _afterSet, ...receipt } = first;
  const reason = recheck.derived.includes(first.recordId) ? DERIVED_COPY_REASON : recheck.unconfirmed.has(first.recordId) ? PARKED_COPY_REASON : KEYED_COPY_REASON;
  return { ...receipt, verified: false, auditContentResidual: true, auditVerificationReason: reason };
}

function contentText(content: MemoryRecord["content"]): string {
  return typeof content === "string" ? content : JSON.stringify(content);
}

/**
 * The reason `verifiablyDeleteMemory` gives when an operation-log entry in the erased place still holds the erased text (Memory's
 * MEMORY_ERASED_AUDIT_RESIDUAL_REASON). A re-check is accepted only for a first pass that failed with this reason alone; when the
 * wording differs, no re-check is accepted, so a change there fails closed.
 */
const HELD_TEXT_REASON = "Erasure is incomplete: an operation-log entry in the erased record's tenant and scope still names the erased id or holds its text.";
/** Memory's MEMORY_ERASED_KEYED_COPY_REASON and MEMORY_ERASED_DERIVED_COPY_REASON, the reasons of a copy held by another record. */
const KEYED_COPY_REASON = "Erasure is incomplete: another record of the erased record's owner, workspace or session still holds the erased text.";
const DERIVED_COPY_REASON = "Erasure is incomplete: a record derived from the erased record still holds the erased text.";
/** The reason of a receipt that only a parked record keeps from verifying: it is listed without its text, so a copy is possible, not found. */
const PARKED_COPY_REASON = "Erasure is not confirmed: a parked record of the erased record's owner, workspace or session may still hold the erased text.";

/**
 * Whether `first` failed only because another entry held the erased text: found and deleted, no dangling link, no file residue,
 * and the held-text reason. A tag copy, a derived fact or any other cause keeps its receipt at verified=false.
 */
function heldTextSignature(first: Awaited<ReturnType<typeof verifiablyDeleteMemory>>): boolean {
  return !first.verified && first.found && first.deleted && first.auditContentResidual && !first.physicalResidual
    && first.physicalResidualReason === undefined && first.danglingLinkIds.length === 0
    && [HELD_TEXT_REASON, KEYED_COPY_REASON, DERIVED_COPY_REASON].includes(first.auditVerificationReason ?? "");
}

/** Whether `other` is in the very scope of `target`: the operation-log entries a verify of `target` reads. */
function sameScope(other: MemoryRecord, target: MemoryRecord): boolean {
  return (["scope", "orgId", "ownerId", "agentId", "workspaceId", "sessionId"] as const).every((field) => ownField(other, field) === ownField(target, field));
}

/** Whether `other` shares the workspace or the owner of `target`. */
function samePlace(other: { readonly workspaceId?: string; readonly ownerId?: string }, target: MemoryRecord): boolean {
  return (target.workspaceId !== undefined && other.workspaceId === target.workspaceId) || (target.ownerId !== undefined && other.ownerId === target.ownerId);
}

/**
 * Whether live `record` holds the erased text of `target`, in its content or a tag: the same text, or a text holding it in the same
 * workspace or owner. The caller reads only the records the erasure could own or that derive from the subject.
 */
function holdsErasedText(record: MemoryRecord, target: MemoryRecord): boolean {
  const text = contentText(target.content);
  if (text === "") return false;
  const held = [contentText(record.content), ...(Array.isArray(record.tags) ? record.tags.filter((tag): tag is string => typeof tag === "string") : [])];
  if (held.some((value) => value === text)) return true;
  return samePlace(record, target) && held.some((value) => value.includes(text));
}

/** The receipt line of a re-check that verified: the first pass's id and keyed digest prefix, then the verdict (failed when an original file is kept). */
function recheckedLine(first: Awaited<ReturnType<typeof verifiablyDeleteMemory>>, verified = true): string {
  return [
    `memory ${first.recordId} ${first.deleted ? "erased" : "NOT erased"}`,
    ...(first.contentSha256 !== undefined ? [`sha256=${first.contentSha256.slice(0, 12)}…`] : []),
    "re-checked after the set",
    verified ? "verified ✓" : "VERIFY FAILED ✗"
  ].join(" · ");
}

/**
 * The line of a re-check that still reads verified=false, from the receipt's own cause: the records in reach holding a copy, by id;
 * else a record derived from the erased record (not named); else the operation-log reason in user words; else that no live record
 * holds a copy.
 */
function heldByLine(recordId: string, recheck: MemoryEraseRecheck, first?: Awaited<ReturnType<typeof verifiablyDeleteMemory>>): string {
  const named = (ids: readonly string[]) => `${ids.slice(0, SHOWN_HOLDERS).join(", ")}${ids.length > SHOWN_HOLDERS ? ` and ${ids.length - SHOWN_HOLDERS} more` : ""}`;
  const holders = recheck.heldBy.get(recordId) ?? [], holding = holders.filter((id) => !recheck.parked.has(id)), possible = holders.filter((id) => recheck.parked.has(id));
  if (recheck.unconfirmed.has(recordId)) return `memory ${recordId}: a copy may be held by parked record ${named(possible)}; the text of a parked record is not read here`;
  const also = possible.length > 0 ? `; a copy may be held by parked record ${named(possible)} too` : "";
  if (holding.length > 0) return `memory ${recordId}: a copy is still held by record ${named(holding)}${also}`;
  if (recheck.derived.includes(recordId) || first?.auditVerificationReason === DERIVED_COPY_REASON) return `memory ${recordId}: ${ERASE_LINE_DERIVED}${also}`;
  if (first?.auditVerificationReason === HELD_TEXT_REASON) return `memory ${recordId}: ${ERASE_LINE_OPERATION_LOG}${also}`;
  return `memory ${recordId}: verified=false after the re-check, with no live record holding a copy; its receipt names the cause${also}`;
}

/** The kinds line 1 names, in this order. */
const KIND_WORDS: ReadonlyArray<readonly [MemoryEraseRecordKind, string, string]> = Object.freeze([
  ["chat-turn", "chat turn", "chat turns"],
  ["remembered-fact", "remembered fact", "remembered facts"],
  ["summary", "summary", "summaries"],
  ["learned-convention", "learned convention", "learned conventions"],
  ["other", "other", "other"]
]);

/** What a matched record is, read from the fields `omega chat` writes, not from its text. */
export type MemoryEraseRecordKind = "chat-turn" | "remembered-fact" | "summary" | "learned-convention" | "other";

/**
 * The kind of `record`: a remembered fact (`remember`'s origin, or the user-fact tag of the chat's /remember), a chat turn (the
 * runtime's automatic turn writes carry `metadata.turnRole`, or with echo demotion off the run id and the conversation tag; a turn
 * checkpoint carries `metadata.checkpointSource`), a summary
 * (the project-init summary, a compaction summary, a record of kind summary), a learned convention, else other.
 */
export function memoryEraseRecordKind(record: MemoryRecord): MemoryEraseRecordKind {
  const metadata: Record<string, unknown> = record.metadata !== null && typeof record.metadata === "object" ? record.metadata as Record<string, unknown> : {};
  const tags: readonly unknown[] = Array.isArray(record.tags) ? record.tags : [];
  const kind: unknown = (record as { readonly kind?: unknown }).kind;
  if (metadata["origin"] === "assistant-remember-tool" || tags.includes("user-fact")) return "remembered-fact";
  if (metadata["turnRole"] === "user" || metadata["turnRole"] === "assistant" || metadata["checkpointSource"] === "omega-chat/turn-checkpoint") return "chat-turn";
  // An automatic turn write with echo demotion off carries no turnRole: the run id, the conversation tag, and session scope or the automatic-write mark.
  if (typeof metadata["runId"] === "string" && tags.includes("conversation") && (record.scope === "session" || metadata["omegaAutomaticWrite"] === true)) return "chat-turn";
  if (metadata["kind"] === "project-init" || metadata["kind"] === "summary" || kind === "summary" || metadata["omegaCompactedTurns"] !== undefined || tags.includes("summary")) return "summary";
  if (metadata["learned"] === true && kind === "procedural") return "learned-convention";
  return "other";
}

/** Line 1's kind words, `: 18 chat turns, 7 remembered facts, 2 summaries`, or "" when every record is of an unknown kind. */
function memoryEraseKindWords(records: readonly MemoryRecord[]): string {
  const counts = new Map<MemoryEraseRecordKind, number>();
  for (const record of records) { const kind = memoryEraseRecordKind(record); counts.set(kind, (counts.get(kind) ?? 0) + 1); }
  if ((counts.get("other") ?? 0) === records.length) return "";
  return `: ${KIND_WORDS.filter(([kind]) => counts.has(kind)).map(([kind, one, many]) => `${counts.get(kind)} ${counts.get(kind) === 1 ? one : many}`).join(", ")}`;
}

/**
 * Whether `record` is selected: its owner, workspace or session is named (OR), and its org is `--org-id` when given (AND). A
 * record selected by its session alone must name no other owner and no other workspace: session ids are not unique across
 * users, so `--user dana --sessions s2` does not reach another owner's record in a session also called s2.
 */
export function memoryEraseSelects(record: MemoryRecord, selection: MemoryEraseSelection, sessions: ReadonlySet<string> = new Set(selection.sessionIds ?? [])): boolean {
  if (selection.orgId !== undefined && record.orgId !== selection.orgId) return false;
  if (selection.ownerId !== undefined && record.ownerId === selection.ownerId) return true;
  if (selection.workspaceId !== undefined && record.workspaceId === selection.workspaceId) return true;
  return record.sessionId !== undefined && sessions.has(record.sessionId)
    && (record.ownerId === undefined || record.ownerId === selection.ownerId)
    && (record.workspaceId === undefined || record.workspaceId === selection.workspaceId);
}

/** The selection as words for line 1 and the refusal: `owner dana or workspace dana or session s1,s2; org acme`, each value scrubbed. */
function selectionWords(selection: MemoryEraseSelection): string {
  return shown(selectionText(selection));
}

function selectionText(selection: MemoryEraseSelection): string {
  const named = [
    ...(selection.ownerId !== undefined ? [`owner ${selection.ownerId}`] : []),
    ...(selection.workspaceId !== undefined ? [`workspace ${selection.workspaceId}`] : []),
    ...(selection.sessionIds !== undefined ? [`session ${selection.sessionIds.join(",")}`] : [])
  ].join(" or ");
  return selection.orgId !== undefined ? `${named}; org ${selection.orgId}` : named;
}

/** `requestedBy` when `--requested-by` is not given: the selector named (the owner, else the workspace, else the sessions), masked like the rest of the receipt. */
function requestedByDefault(selection: MemoryEraseSelection): string {
  if (selection.ownerId !== undefined) return redactSecretsInText(selection.ownerId, { values: environmentSecretValues() });
  if (selection.workspaceId !== undefined) return redactSecretsInText(`workspace:${selection.workspaceId}`, { values: environmentSecretValues() });
  return `sessions:${[...new Set((selection.sessionIds ?? []).map(storableSessionName))].join(",")}`;
}

function output(io: MemoryEraseIo, json: boolean, body: unknown, lines: readonly string[]): void {
  io.stdout.write(json ? `${JSON.stringify(body, null, 2)}\n` : `${lines.join("\n")}\n`);
}
// (S8): `--blocks`, appended so no line above moves. Each selected block (its owner is --user, or its workspace is
// --workspace-id) is erased with verifiablyEraseMemoryBlock after the records, and its receipt is written to <receipt-dir>/<blockId>.json.
import { eraseMemoryBlockWithReceipt, memoryBlockShortIdOf, memoryEraseSelectsBlock, summarizeMemoryBlockErasure, writeMemoryBlockReceipt } from "./memory-block-erasure.js"; import { openMemoryFile, requireWritableMemory } from "./project-memory-store.js";
import type { MemoryBlock, MemoryBlockErasureReceipt } from "@omega/memory";

async function eraseSelectedBlocks(store: FileMemoryStore, blocks: readonly MemoryBlock[], receiptFile: (id: string) => string, options: { readonly reason: string; readonly requestedBy: string }): Promise<MemoryBlockErasureReceipt[]> {
  const receipts: MemoryBlockErasureReceipt[] = [];
  for (const block of blocks) {
    const receipt = await eraseMemoryBlockWithReceipt(store, block, options);
    if (path.basename(block.id) === block.id) await writeMemoryBlockReceipt(receiptFile(block.id), receipt);
    receipts.push(receipt);
  }
  return receipts;
}

/** `1 block erased, 1 verified · ` for the count line of an erase with --blocks. */
function blockCountWords(receipts: readonly MemoryBlockErasureReceipt[]): string {
  const erased = receipts.filter((receipt) => receipt.found).length;
  return `${erased} block${erased === 1 ? "" : "s"} erased, ${receipts.filter((receipt) => receipt.verified).length} verified · `;
}

// (S8): the dry run counts the ids it does not print, and `--verify-receipts` re-checks a receipt folder against the store
// as it reads at the call (for example after a restart). Appended so no line above moves.
import { readdir, readFile } from "node:fs/promises";
import { recheckMemoryDeletionReceipt, type MemoryDeletionReceiptRecheck } from "@omega/memory";

/** The dry run's count of the ids it did not print, `  … 24 more (all with --verbose)`, or nothing. */
function moreLine(hidden: number): string[] {
  return hidden > 0 ? [`  … ${hidden} more (all with --verbose)`] : [];
}

/** The flags `--verify-receipts` reads with it; a selector or an erase option is refused, so a re-check erases nothing. */
const VERIFY_RECEIPTS_VALUE_FLAGS: readonly string[] = Object.freeze(["--store", "--receipt-dir", "--session-store"]);
const VERIFY_RECEIPTS_SWITCHES: readonly string[] = Object.freeze(["--verify-receipts", "--json"]);

/** One receipt file's re-check: the file name, and the result, or `undefined` when the file is not a readable erase receipt. */
interface VerifiedReceiptFile {
  readonly file: string;
  readonly result?: MemoryDeletionReceiptRecheck;
  /** The receipt was written when its record was already gone and holds no digest, so only the id is checked. */
  readonly idOnly?: true;
  /** Set instead of `result` for the receipt of a chat session. */
  readonly chat?: ChatSessionReceiptCheck;
  /** The chat session store that could not be read for it. */
  readonly unreadStore?: string;
}

/**
 * `omega memory erase --verify-receipts [--receipt-dir <dir>] [--store <path>]`: every `*.json` receipt in the folder is re-checked
 * against the store as it reads at the call, with the memory package's recheckMemoryDeletionReceipt (the id is absent, and no live
 * record or operation-log entry holds the receipt's keyed digest). One line per receipt that fails, then `N receipts re-checked: M
 * verified`; exit 0 when every receipt verifies, 3 otherwise. Another person's own copy of the text does not count, as in the erase
 * itself (the receipt's `ownerMark`); for a receipt of an earlier release, which has no mark, it does. Value-free: ids and counts. Nothing is erased or written.
 * The receipt of a chat session is checked against `--session-store` instead (chat-session-receipt.ts).
 */
async function memoryEraseVerifyReceipts(io: MemoryEraseIo, json: boolean, values: ReadonlyArray<readonly [string, string]>, switches: ReadonlySet<string>, last: (...flags: string[]) => string | undefined): Promise<number> {
  const extra = [...values.map(([flag]) => flag).filter((flag) => !VERIFY_RECEIPTS_VALUE_FLAGS.includes(flag)), ...[...switches].filter((flag) => !VERIFY_RECEIPTS_SWITCHES.includes(flag))];
  if (extra.length > 0) {
    return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_FLAG_REFUSED", `--verify-receipts re-checks a receipt folder and takes no ${[...new Set(extra)].join(", ")}. Nothing was erased.`, "Run omega memory erase --verify-receipts with --receipt-dir, --store and --session-store only."), 2);
  }
  const receiptDir = last("--receipt-dir") ?? DEFAULT_RECEIPT_DIR;
  let names: string[];
  try {
    names = (await readdir(receiptDir)).filter((name) => name.endsWith(".json")).sort();
  } catch {
    return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_RECEIPT_DIR", `The receipt folder ${shown(receiptDir)} does not exist or cannot be read. Nothing was re-checked.`, "Pass --receipt-dir with the folder omega memory erase wrote its receipts to."), 1);
  }
  if (names.length === 0) {
    return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_RECEIPT_DIR", `The receipt folder ${shown(receiptDir)} holds no receipt. Nothing was re-checked.`, "Pass --receipt-dir with the folder omega memory erase wrote its receipts to."), 1);
  }
  const opened = await openEraseStores(last("--store")), stores = opened.filter(({ left }) => left === undefined), memoryLeft = opened.flatMap(({ left }) => left ?? []);
  const storeNames = stores.map(({ storePath }) => shown(path.basename(storePath))).join(" and ");
  const copyLeft = copyWords(await copiesHere()), { stores: sessionStores, unknown: stateFolderUnknown } = await chatStoresToCheck(last("--session-store")), chats = await checkChatSessionReceipts(receiptDir, names, sessionStores);
  if (chats.size < names.length && stores.length === 0) return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_STORE", `No receipt was re-checked. ${memoryLeft.join(" ")}`, "Pass --store with the store the receipts were written from."), 1); else if (chats.size < names.length) try {
    for (const { storePath } of stores) await access(storePath, constants.R_OK);
  } catch {
    return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_STORE", `The store ${storeNames} does not exist or cannot be read, so no receipt can be re-checked against it.`, "Pass --store with the store the receipts were written from."), 1);
  }
  const checked: VerifiedReceiptFile[] = [], erasedIds = names.map((name) => name.slice(0, -".json".length)); // a record made from any of them counts as a copy
  for (const file of names) {
    const chat = chats.get(file);
    if (chat !== undefined) { checked.push({ file, ...chat }); continue; }
    const receipt = await readReceiptFile(path.join(receiptDir, file));
    const idOnly = receipt?.recordId !== undefined && receipt.found === false && receipt.contentSha256 === undefined;
    if (receipt === undefined) checked.push({ file });
    else checked.push({ file, result: mergeRechecks(await Promise.all(stores.map(({ store }) => recheckMemoryDeletionReceipt(store, { ...receipt, erasedIds })))), ...(idOnly ? { idOnly } : {}) });
  }
  const isVerified = (entry: VerifiedReceiptFile): boolean => (entry.chat ?? entry.result)?.verified === true, failed = checked.filter((entry) => !isVerified(entry));
  const verified = checked.length - failed.length, against = [...(chats.size < names.length ? stores.map(({ storePath }) => storePath) : []), ...(chats.size > 0 ? sessionStores : [])].map((file) => shown(path.basename(file))).filter((name, index, all) => all.indexOf(name) === index).join(" and ");
  const shownDir = `${shown(receiptDir).replace(/\/+$/u, "")}/`;
  output(io, json, {
    store: (stores[0] ?? opened[0]!).storePath, ...(memoryLeft.length > 0 ? { memoryLeft } : {}), ...(stores.length > 1 ? { stores: stores.map(({ storePath }) => storePath) } : {}), ...(chats.size > 0 ? { sessionStore: sessionStores[0]!, ...(sessionStores.length > 1 ? { sessionStores: [...sessionStores] } : {}), ...(stateFolderUnknown !== undefined ? { stateFolderUnknown } : {}) } : {}), receiptDir, verifyReceipts: true, checked: checked.length, verified, ...copyLeft.body,
    receipts: checked.map(({ file, result, idOnly, chat }) => (chat !== undefined ? { file, ...chat } : result === undefined ? { file, readable: false, verified: false } : { file, ...result, heldBy: [...result.heldBy], ...(idOnly ? { idOnly } : {}) }))
  }, [
    ...failed.map((entry) => `  ${entry.chat !== undefined ? failedChatReceiptLine(entry.chat, entry.file, entry.unreadStore) : failedReceiptLine(entry)}`),
    `${checked.length} receipt${checked.length === 1 ? "" : "s"} re-checked: ${verified} verified (${shownDir} against ${against})`,
    ...(chats.size > 0 && stateFolderUnknown !== undefined ? [`not checked: ${stateFolderWords(stateFolderUnknown)}`] : []), ...copyLeft.words.map((words) => `not checked: ${words}`), ...copyLeft.brought, ...(chats.size < names.length ? memoryLeft : []), ...idOnlyLine(checked), ...chatReceiptLines(checked, sessionStores.slice(1).find((store) => path.basename(path.dirname(path.dirname(store))) === "chats-apart")),
    ...(failed.some((entry) => entry.chat === undefined) ? ["Next: erase each copy named above, write a new receipt with omega memory delete <id> --erase --receipt-out <receipt-dir>/<id>.json, then run omega memory erase --verify-receipts again"] : [])
  ]);
  return verified === checked.length && copyLeft.words.length === 0 && (chats.size === 0 || stateFolderUnknown === undefined) ? 0 : ERASE_EXIT_UNVERIFIED;
}

/** The receipt fields the re-check reads, from a JSON file `omega memory erase` wrote, or `undefined` when it is not one. */
async function readReceiptFile(file: string): Promise<{ readonly recordId?: string; readonly blockId?: string; readonly found?: boolean; readonly contentSha256?: string; readonly ownerMark?: unknown; readonly verified?: boolean; readonly textCause?: true } | undefined> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, "utf8"));
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const body = parsed as Record<string, unknown>;
  const own = (key: string): unknown => (Object.hasOwn(body, key) ? body[key] : undefined);
  if (own("protocol") !== "omega-memory-deletion/v0") return undefined;
  const recordId = own("recordId"), blockId = own("blockId"), found = own("found"), contentSha256 = own("contentSha256"), verified = own("verified") === true;
  if (typeof recordId === "string" && recordId !== "") {
    return { recordId, verified, ...(typeof found === "boolean" ? { found } : {}), ...(typeof contentSha256 === "string" ? { contentSha256 } : {}), ownerMark: own("ownerMark"), ...(found !== false && (own("auditContentResidual") === true || typeof own("auditVerificationReason") === "string") ? { textCause: true } : {}) };
  }
  return typeof blockId === "string" && blockId !== "" ? { blockId, verified } : undefined;
}

/** What the check of the verified receipts that hold no digest leaves out: one line, or nothing when there is none. */
function idOnlyLine(checked: readonly VerifiedReceiptFile[]): string[] {
  const ids = checked.flatMap(({ result, idOnly }) => (idOnly && result?.verified === true ? [shown(result.id)] : []));
  if (ids.length === 0) return [];
  const named = `${ids.slice(0, SHOWN_HOLDERS).join(", ")}${ids.length > SHOWN_HOLDERS ? ` and ${ids.length - SHOWN_HOLDERS} more` : ""}`;
  return [`Only the id was checked for ${named}: the receipt was written when the record was already gone. A copy of its text in another record is not looked for, neither whole nor inside a longer text`];
}
/** What {@link writeDeletionReceipt} did: the reason it left the file as it is, or what the new receipt does not say. */
export interface WrittenDeletionReceipt {
  readonly kept?: string;
  readonly note?: string;
}
/**
 * Write the receipt of `omega memory delete <id> --erase` to `file`. When the erase found no record under the id and `file` holds
 * a receipt of the same id that reads `verified: false`, that receipt stays until no whole copy of its text is left: the erase of
 * an id that is gone does not look for the text, so its receipt would hide the copy the first one found. The digest of the first
 * receipt is compared with the content and the tags of every record of `store`, not with its metadata. `store` is undefined for a tenant's delete, which reads no record of
 * another tenant: the receipt that failed then stays.
 */
export async function writeDeletionReceipt(file: string, receipt: JsonObject, store: FileMemoryStore | undefined): Promise<WrittenDeletionReceipt> {
  const earlier = ownField(receipt, "found") === false ? await readReceiptFile(file) : undefined;
  const failed = earlier !== undefined && earlier.verified !== true && earlier.recordId !== undefined && earlier.recordId === ownField(receipt, "recordId")
    && (earlier.contentSha256 !== undefined || earlier.textCause === true); // with neither, the files or a link failed it, or its erase never had the text either: the new receipt answers that
  if (failed) {
    const left = store === undefined ? undefined : await recheckMemoryDeletionReceipt(store, { ...earlier, found: true, verified: true });
    if (left?.verified !== true || ownField(receipt, "verified") !== true) return { kept: keptReceiptLine(file, left) };
  }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  return failed ? { note: `the receipt there had failed. No record holds the whole text in its content or a tag any more; a copy in metadata or inside a longer text is not looked for` } : {};
}
/** Why the receipt in `file` stays, by id and count only, and what to do. */
function keptReceiptLine(file: string, left: MemoryDeletionReceiptRecheck | undefined): string {
  const stays = `The receipt in ${shown(file)} failed and stays as it is`;
  if (left === undefined) return `${stays}: this erase found nothing under the id, so it cannot answer it.`;
  const copies = copiesLeft(left);
  if (!left.digestCompared) return `${stays}: ${NO_DIGEST}.\nNext: look for the text with omega memory list --json, erase what still holds it, then move that file away and run this command again.`;
  if (copies.length === 0) return `${stays}: this erase does not verify either.\nNext: run it with --json and act on the reason its receipt gives, then run it again.`;
  if (left.heldBy.length === 0) return `${stays}: ${copies.join("; ")}.\nNext: erase the deleted record those entries belong to with omega memory delete <its-id> --erase, then run this command again.`;
  return `${stays}: ${copies.join("; ")}.\nNext: erase that copy with omega memory delete <its-id> --erase, then run this command again. If it is not part of this erase, such as the same words of another person, move that file away first.`;
}
const NO_DIGEST = "the receipt has no keyed digest this store can compare, so copies cannot be looked for";
/** The whole copies a re-check found: the records by id, and the count of operation-log entries. */
function copiesLeft(result: MemoryDeletionReceiptRecheck): string[] {
  return [
    ...(result.heldBy.length > 0 ? [`a copy is held by record ${result.heldBy.slice(0, SHOWN_HOLDERS).map(shown).join(", ")}${result.heldBy.length > SHOWN_HOLDERS ? ` and ${result.heldBy.length - SHOWN_HOLDERS} more` : ""}`] : []),
    ...(result.operationsHolding > 0 ? [`${result.operationsHolding} operation-log entr${result.operationsHolding === 1 ? "y holds" : "ies hold"} its text`] : [])
  ];
}
/** The line of one receipt that did not verify: the id, then each cause found, by id and count only. */
function failedReceiptLine({ file, result }: VerifiedReceiptFile): string {
  if (result === undefined) return `receipt ${shown(file)}: not a readable erase receipt`;
  const causes = [
    ...(result.idPresent ? [`the ${result.kind} is in the store again`] : []),
    ...copiesLeft(result),
    ...(!result.digestCompared ? [NO_DIGEST] : []),
    ...(result.physicalResidual ? ["the store reports file residue"] : []),
    ...(result.receiptUnverified ? ["its erase receipt reads verified=false"] : [])
  ];
  const id = result.kind === "block" ? `block ${shown(memoryBlockShortIdOf(result.id))}` : `memory ${shown(result.id)}`;
  return `${id}: ${causes.length > 0 ? causes.join("; ") : "a check could not run"} · VERIFY FAILED ✗`;
}

/** The chat session stores a receipt is checked against: the named one, else each one of this project that the erase can have written it for. */
async function chatStoresToCheck(named: string | undefined): Promise<{ readonly stores: readonly [string, ...string[]]; readonly unknown?: string }> { if (named !== undefined) return { stores: [named] };
  const [{ chatStoresOf }, { stores, unknown }] = await Promise.all([import("./chat/chats-place.js"), ownChatStores(process.cwd())]); return { stores: chatStoresOf(stores, process.env), ...(unknown !== undefined ? { unknown } : {}) };
}
/** The receipts of chat sessions among `names`, each checked against every one of `stores`, by file name: what one of them holds fails it. The module is loaded only for one. */
async function checkChatSessionReceipts(receiptDir: string, names: readonly string[], stores: readonly [string, ...string[]]): Promise<Map<string, { readonly chat: ChatSessionReceiptCheck; readonly unreadStore?: string }>> {
  const found = new Map<string, { readonly chat: ChatSessionReceiptCheck; readonly unreadStore?: string }>();
  for (const file of names) {
    const body: unknown = await readFile(path.join(receiptDir, file), "utf8").then(JSON.parse).catch(() => undefined);
    if (body === null || typeof body !== "object" || ownField(body, "kind") !== "chat-session") continue;
    const module = await import("./chat-session-receipt.js"), receipt = module.chatSessionReceiptIn(body);
    if (receipt === undefined) continue;
    const [first, ...rest] = stores;
    let chat = await module.recheckChatSessionReceipt(first, file, receipt), unreadStore = chat.storeRead ? undefined : first;
    for (const store of rest) {
      const next = await module.recheckChatSessionReceipt(store, file, receipt);
      if (!next.storeRead) unreadStore ??= store;
      chat = {
        ...chat, storeRead: chat.storeRead && next.storeRead, idPresent: chat.idPresent || next.idPresent,
        savedOutputPresent: chat.savedOutputPresent || next.savedOutputPresent, verified: chat.verified && next.verified
      };
    }
    found.set(file, { chat, ...(unreadStore !== undefined ? { unreadStore } : {}) });
  }
  return found;
}
/** The line of a chat session's receipt that did not verify. */
function failedChatReceiptLine(check: ChatSessionReceiptCheck, file: string, unreadStore: string | undefined): string {
  const causes = [
    ...(check.receiptChanged ? [`its receipt ${shown(file)} does not read as the erase wrote it`] : []),
    ...(check.receiptUnverified ? ["its erase receipt reads verified=false"] : []),
    ...(unreadStore === undefined ? [] : [`the chat session store ${shown(unreadStore)} is not there or cannot be read as a whole`]),
    ...(check.idPresent ? ["the chat session is in the store again"] : []),
    ...(check.savedOutputPresent ? ["tool output it saved is in the store"] : [])
  ];
  return `chat session ${shown(check.sessionId)}: ${causes.join("; ")} · VERIFY FAILED ✗`;
}
/** What the check of chat sessions leaves out, and the way on for one that failed. `apart` is the store of the chats kept in the Omega home, when there is one. */
function chatReceiptLines(checked: readonly VerifiedReceiptFile[], apart: string | undefined): string[] {
  const chats = checked.flatMap(({ chat }) => (chat === undefined ? [] : [chat]));
  const gone = chats.filter((chat) => chat.verified).length;
  return [
    ...(gone > 0 ? [`${gone} chat session${gone === 1 ? " is" : "s are"} gone from the store. A copy of the words under another session is not looked for: the receipt holds no digest of them`] : []),
    ...(chats.some((chat) => !chat.storeRead) ? [`Next: pass --session-store with the chat session store of the erase${apart === undefined || checked.some(({ unreadStore }) => unreadStore === apart) ? "" : `. The chats of this folder that were kept in the Omega home are in ${apart}`}`] : []),
    ...(chats.some((chat) => chat.idPresent) ? ["Next: run the erase with --transcripts again for each chat session that is in the store again; it writes a new receipt"] : []),
    ...(chats.some((chat) => !chat.idPresent && (chat.receiptChanged || chat.receiptUnverified)) ? ["Next: the receipt of a chat session that is gone is not written again. Erase what still holds its words, then move the receipt that failed out of the folder"] : [])
  ];
}

// (S8): `--transcripts`, appended so no cited line above moves. The saved chat sessions the selection names (see
// chat-session-erasure.ts) are erased after the records and the blocks, one receipt `<recordId>.json` per session in the same
// receipt folder; a session receipt that reads verified=false makes the exit status 3. The session module is loaded only
// when --transcripts is given.
type ChatSessionErasureModule = typeof import("./chat-session-erasure.js");

/** The selected sessions of one store. */
interface SelectedStore {
  readonly storePath: string;
  readonly records: Awaited<ReturnType<ChatSessionErasureModule["listChatSessionRecords"]>>;
  readonly matches: ReturnType<ChatSessionErasureModule["chatSessionMatch"]>[];
  /** Sessions that name the masked form of the user's id. They stay: whose they are is not known. */
  readonly masked: number;
}

/** The selected sessions of every store, the first of which `storePath` names. */
interface SelectedTranscripts extends SelectedStore {
  readonly module: ChatSessionErasureModule;
  readonly stores: readonly SelectedStore[];
  /** The project folder whose chats these are, or undefined when a named store does not tell it. */
  readonly folder: string | undefined;
  /** The notes of sessions whose past turns an earlier delete left, beside each store; the first is the one a new note goes in. None without a `folder`. */
  readonly notes: readonly string[];
  /** The project whose sessions alone `--sessions` takes in shared folders (`projectOfNames`). */
  readonly project: Awaited<ReturnType<typeof projectOfNames>>;
  /** The line about a store that stays because a link leads it out of the project (chat/chats-place.ts). */
  readonly left?: string;
  /** The other stores of the folder's chats that are known: their sessions stay. */
  readonly elsewhere: readonly string[];
  /** Those of them that hold sessions the selection names too, and how many. One behind a link is another project's and not among them. */
  readonly matchedElsewhere: readonly { readonly store: string; readonly count: number }[];
  /** Sessions with a name of `--sessions` in a folder that projects share, which are not known to be this folder's: they stay. */
  readonly ofOtherProjects: readonly { readonly store: string; readonly records: SelectedStore["records"] }[];
  /** How many of the sessions that only `--sessions` selects name another project than this folder's. */
  readonly ofNamedProjects: number;
  /** The sessions that `--user` takes of other projects, by the folder they were started in, or the project they name. */
  readonly ofPersonElsewhere: readonly PersonsChats[];
  /** The user's config file, when it cannot be read: it can name a state folder, whose chats are then not found. */
  readonly stateFolderUnknown?: string;
  /** Only the store of `--session-store` is erased. */
  readonly isNamed: boolean;
}

/** The saved chat sessions `--transcripts` selects, undefined without the flag, or why a store cannot be erased from. */
async function selectTranscripts(switches: ReadonlySet<string>, sessionStore: string | undefined, selection: MemoryEraseSelection): Promise<SelectedTranscripts | string | undefined> {
  if (!switches.has("--transcripts")) return undefined;
  const module = await import("./chat-session-erasure.js");
  const folder = sessionStore !== undefined ? await sessionFolder(sessionStore) : process.cwd(), usual = await usualChatStores(folder ?? process.cwd());
  const place = sessionStore !== undefined ? { stores: [sessionStore] } : usual, others = [...usual.stores.filter((store) => !place.stores.some((one) => isSameChatStore(one, store))), ...usual.beside.filter((store) => !place.stores.some((one) => chatStoreFolder(one) === chatStoreFolder(store)))];
  const elsewhere = [...others, ...usual.linked.filter((store) => !place.stores.some((one) => isSameChatStore(one, store)))];
  const stores: SelectedStore[] = [], ofOtherProjects: { readonly store: string; readonly records: SelectedStore["records"] }[] = [], project = await projectOfNames(selection, usual.shared, folder ?? process.cwd()), ownProject = sessionStore === undefined ? project : undefined;
  for (const storePath of place.stores) {
    const { records, ofOthers } = await selectSessions(module, storePath, selection, ownProject, sessionStore === undefined ? folder : undefined);
    if (ofOthers.length > 0) ofOtherProjects.push({ store: storePath, records: ofOthers });
    const matches = await module.chatSessionMatchesWithOutputs(storePath, records);
    if (typeof matches === "string") return matches;
    stores.push({ storePath, records, matches, masked: await maskedSessions(module, storePath, ownField(selection, "ownerId")) });
  }
  const matchedElsewhere: { readonly store: string; readonly count: number }[] = [];
  for (const store of others) {
    const { records, ofOthers } = await selectSessions(module, store, selection, project, sessionStore === undefined ? folder : undefined);
    if (records.length > 0) matchedElsewhere.push({ store, count: records.length });
    if (ofOthers.length > 0) ofOtherProjects.push({ store, records: ofOthers });
  }
  return {
    module, stores, storePath: place.stores[0] ?? module.DEFAULT_CHAT_SESSION_STORE,
    records: stores.flatMap((store) => store.records), matches: stores.flatMap((store) => store.matches),
    masked: stores.reduce((sum, store) => sum + store.masked, 0),
    folder, notes: folder === undefined ? [] : usual.notes, project: ownProject, elsewhere, ...(sessionStore === undefined && usual.left.length > 0 ? { left: usual.left.join(" ") } : {}),
    ...(usual.unknown !== undefined ? { stateFolderUnknown: usual.unknown } : {}), isNamed: sessionStore !== undefined,
    matchedElsewhere, ofOtherProjects, ofPersonElsewhere: sessionStore === undefined ? await personsChatsElsewhere(module, selection, stores.flatMap((store) => store.records), process.cwd()) : [], ofNamedProjects: sessionStore === undefined ? await countOfNamedProjects(module, selection, stores.flatMap((store) => store.records), process.cwd()) : 0
  };
}

/** Erases the selected sessions store by store. Two stores can hold copies of one session, with one receipt file for both: one that did not verify stays in it. */
async function eraseTranscripts(transcripts: SelectedTranscripts, receiptDir: string, options: { readonly reason: string; readonly requestedBy: string }, inDoubt: boolean): ReturnType<ChatSessionErasureModule["eraseChatSessions"]> {
  const receipts: Awaited<ReturnType<ChatSessionErasureModule["eraseChatSessions"]>> = [];
  for (const store of transcripts.stores) receipts.push(...await transcripts.module.eraseChatSessions(store.storePath, store.records, receiptDir, options));
  for (const receipt of receipts.filter(({ recordId, verified }) => !verified && receipts.some((other) => other.recordId === recordId && other.verified))) await writeFile(transcripts.module.chatSessionReceiptFile(receiptDir, receipt.recordId), `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  if (!inDoubt) return receipts;
  const doubted = receipts.map((receipt) => ({ ...receipt, heldReason: receipt.heldReason ?? transcripts.module.CHAT_SESSION_COPY_REASON, verified: false }));
  for (const receipt of doubted) await writeFile(transcripts.module.chatSessionReceiptFile(receiptDir, receipt.recordId), `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  return doubted;
}

function leftLines(transcripts: SelectedTranscripts | undefined, memoryLeft: readonly string[]): string[] {
  return [...memoryLeft, ...(transcripts?.left === undefined ? [] : [transcripts.left])];
}

/** The lines about sessions that name another project and go all the same: on the screen, and in a script on stderr, where stdout stays as it was before the lines. */
function namedProjectsLines(io: MemoryEraseIo, json: boolean, transcripts: SelectedTranscripts | undefined): string[] {
  const named = transcripts?.ofNamedProjects ?? 0, persons = transcripts?.ofPersonElsewhere ?? [], count = persons.reduce((sum, one) => sum + one.sessions, 0);
  const lines = [
    ...(named > 0 ? [`${named} of these chat sessions name${named === 1 ? "s" : ""} another project: started with --project, or in a folder that shared the .omega of this one before`] : []),
    ...(count > 0 ? [`${count} of these chat sessions belong${count === 1 ? "s" : ""} to another project, as --user takes every chat of that person: ${persons.slice(0, SHOWN).map(({ folder, project }) => folder !== undefined ? shown(folder) : project !== undefined ? `project ${shownValue(project)}` : "a project whose name is not saved").join(", ")}${persons.length > SHOWN ? ` and ${persons.length - SHOWN} more` : ""}`] : [])
  ];
  if (json || lines.length === 0) return [];
  if (io.stdout.isTTY === true) return lines;
  (io.stderr ?? process.stderr).write(lines.map((line) => `${line}\n`).join(""));
  return [];
}

/** The dry run's lines naming the saved tool output files that go with the selected sessions: the first few, or all with --verbose. */
function transcriptOutputLines(transcripts: SelectedTranscripts | undefined, verbose: boolean): string[] {
  const lines = (transcripts?.matches ?? []).flatMap((match) => transcripts!.module.chatSessionOutputLines(match, shownValue));
  return [...lines.slice(0, verbose ? undefined : SHOWN).map((line) => `  ${line}`), ...moreLine(verbose ? 0 : lines.length - SHOWN)];
}

/** `1 chat session`, `2 chat sessions`. */
function transcriptWords(count: number): string {
  return `${count} chat session${count === 1 ? "" : "s"}`;
}

/** A session id as a line shows it: the scrub every typed value gets. */
function shownValue(value: string): string {
  return shown(value);
}

/** The `--json` fields of `--transcripts`. */
function transcriptsBody(transcripts: SelectedTranscripts, receipts: ReadonlyArray<Awaited<ReturnType<ChatSessionErasureModule["eraseChatSessions"]>>[number]>): JsonObject {
  return {
    sessionStore: transcripts.storePath,
    ...(transcripts.stores.length > 1 ? { sessionStores: transcripts.stores.map((store) => store.storePath) } : {}), ...(transcripts.left !== undefined ? { sessionsLeft: transcripts.left } : {}), ...(transcripts.matchedElsewhere.length > 0 ? { sessionsElsewhere: transcripts.matchedElsewhere.map((one) => ({ ...one })) } : {}), ...(transcripts.ofOtherProjects.length > 0 ? { sessionsOfOtherProjects: transcripts.ofOtherProjects.map(({ store, records }) => ({ store, count: records.length })) } : {}), ...(transcripts.stateFolderUnknown !== undefined && !transcripts.isNamed ? { stateFolderUnknown: transcripts.stateFolderUnknown } : {}),
    ...(transcripts.ofNamedProjects > 0 ? { sessionsNamingOtherProjects: transcripts.ofNamedProjects } : {}), ...(transcripts.ofPersonElsewhere.length > 0 ? { sessionsOfPersonInOtherProjects: transcripts.ofPersonElsewhere.map((one) => ({ ...one })) } : {}), sessionsMatched: transcripts.records.length,
    sessions: transcripts.matches.map(({ savedOutputs, ...match }) => ({ ...match, ...(savedOutputs !== undefined ? { savedOutputs: [...savedOutputs] } : {}) })),
    sessionsErased: receipts.filter((receipt) => receipt.erased).length,
    sessionsVerified: receipts.filter((receipt) => receipt.verified).length,
    sessionReceipts: receipts.map((receipt) => ({ ...receipt, heldBy: [...receipt.heldBy] }))
  };
}

export const MEMORY_ERASE_USER_DATA_DOCS = omegaDocsUrl("how-to/memory/erase-a-users-data");

/** The trailing line: what this erase leaves, by what it was asked to erase. */
function notErasedHereLine(blocks: boolean, transcripts: boolean, files: boolean, left: readonly string[]): string {
  const stays = [...(files ? ["the original files named above"] : []), ...(blocks ? [] : ["memory blocks"]), ...(transcripts ? [] : ["chat transcripts"]), ...left];
  if (stays.length === 0) return "not erased here: nothing";
  const words = stays.length === 1 ? stays[0] : `${stays.slice(0, -1).join(", ")} and ${stays.at(-1)}`;
  return `not erased here: ${words} (docs: ${MEMORY_ERASE_USER_DATA_DOCS})`;
}

// ---- the verified=false lines come from each receipt's own cause ----

/** The re-check line of a receipt whose erased text a record derived from it holds. */
export const ERASE_LINE_DERIVED = "verified=false after the re-check: a record derived from the erased record still holds its text";
/** The re-check line of a receipt that failed on the operation-log reason with no record holding a copy. */
export const ERASE_LINE_OPERATION_LOG = "verified=false after the re-check: an operation-log entry in this record's place still names it or holds its text";

/** A record's id field as the store reads it: a non-empty string, else "" (no owner, no workspace). */
function idOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** For a target, the ids of the records of its owner (`sameOwner`). Built once per owner and organization, not once per target. */
function idsByOwner(records: readonly MemoryRecord[]): (target: MemoryRecord) => ReadonlySet<string> {
  const ofOwner = new Map<string, MemoryRecord[]>(), known = new Map<string, ReadonlySet<string>>();
  for (const record of records) {
    const owner = idOf(ownField(record, "ownerId")), list = ofOwner.get(owner);
    if (list === undefined) ofOwner.set(owner, [record]);
    else list.push(record);
  }
  return (target) => {
    const owner = idOf(ownField(target, "ownerId")), key = JSON.stringify([owner, idOf(ownField(target, "orgId"))]);
    const ids = known.get(key) ?? new Set((ofOwner.get(owner) ?? []).filter((record) => sameOwner(record, target)).map((record) => record.id));
    known.set(key, ids);
    return ids;
  };
}

/** Whether `other` is not of a known other organization and has the owner of `target` (two records with no owner share the absent owner). */
function sameOwner(other: { readonly ownerId?: string; readonly orgId?: string }, target: MemoryRecord): boolean {
  return !(idOf(other.orgId) !== "" && idOf(target.orgId) !== "" && other.orgId !== target.orgId) && idOf(other.ownerId) === idOf(target.ownerId);
}

/**
 * Whether the erasure of `target` could own `other` (Memory's rule, fi-security ruling 2026-11-30 item 1): not of a known other
 * organization, and of the same owner, or with no owner in the workspace or the session of `target`.
 */
function couldOwn(other: { readonly ownerId?: string; readonly orgId?: string; readonly workspaceId?: string; readonly sessionId?: string }, target: MemoryRecord): boolean {
  if (idOf(other.orgId) !== "" && idOf(target.orgId) !== "" && other.orgId !== target.orgId) return false;
  if (idOf(other.ownerId) === idOf(target.ownerId)) return true;
  return idOf(other.ownerId) === "" && ((idOf(target.workspaceId) !== "" && other.workspaceId === target.workspaceId) || (idOf(target.sessionId) !== "" && other.sessionId === target.sessionId));
}

/** Whether `record`'s metadata links it to a record of `subject` (a summary or consolidated record, a conversation fact, a migration, a promotion). */
function derivedFrom(record: MemoryRecord, subject: ReadonlySet<string>): boolean {
  const metadata: unknown = record.metadata, fact: unknown = metadata !== null && typeof metadata === "object" ? (metadata as Record<string, unknown>)["fact"] : undefined;
  const read = (container: unknown, key: string): unknown => container !== null && typeof container === "object" && Object.hasOwn(container, key) ? (container as Record<string, unknown>)[key] : undefined;
  const ids = (value: unknown): unknown[] => Array.isArray(value) ? value : [value];
  const spans = read(fact, "sourceSpans");
  return [
    ...ids(read(metadata, "consolidatedFrom")), ...ids(read(metadata, "sourceRecordIds")), read(metadata, "migratedRecordId"),
    ...ids(read(fact, "sourceRecordIds")), ...(Array.isArray(spans) ? spans.map((span) => read(span, "recordId")) : []), read(read(fact, "eventTime"), "sourceRecordId")
  ].some((id) => typeof id === "string" && subject.has(id));
}

/**
 * The closing lines for the receipts that read verified=false, one per cause, each with its count: a copy held by a record in reach
 * ("erase it too"); a copy held by a record derived from the erased record; the operation-log reason; what another program did
 * with the memory file; any other cause. No line when every receipt verified.
 */
function unverifiedHints(receipts: ReadonlyArray<Awaited<ReturnType<typeof verifiablyDeleteMemory>>>, recheck: MemoryEraseRecheck, storePath: string): string[] {
  const counts = { reach: 0, parked: 0, derived: 0, log: 0, fileUse: 0, rest: 0 };
  for (const receipt of receipts) {
    if (receipt.verified) continue;
    if (recheck.unconfirmed.has(receipt.recordId)) counts.parked += 1;
    else if (recheck.heldBy.get(receipt.recordId)?.some((id) => !recheck.parked.has(id)) === true) counts.reach += 1;
    else if (recheck.derived.includes(receipt.recordId) || receipt.auditVerificationReason === DERIVED_COPY_REASON) counts.derived += 1;
    else if (receipt.auditVerificationReason === HELD_TEXT_REASON) counts.log += 1;
    else if (memoryFileUseDuringErase(receipt) !== undefined) counts.fileUse += 1;
    else counts.rest += 1;
  }
  return [
    ...(counts.reach > 0 ? [`${counts.reach} receipt(s) read verified=false: another record outside this request holds the same text; erase it too, then re-check with omega memory delete <id> --erase`] : []),
    ...(counts.parked > 0 ? [`${counts.parked} receipt(s) read verified=false: a parked record outside this request may hold the same text, and its text is not read here; if you do not need that record, erase it too, then re-check with omega memory delete <id> --erase`] : []),
    ...(counts.derived > 0 ? [`${counts.derived} receipt(s) read verified=false: a record derived from the erased record still holds its text; re-check with omega memory delete <id> --erase`] : []),
    ...(counts.log > 0 ? [`${counts.log} receipt(s) read verified=false: an operation-log entry in the erased record's place still names it or holds its text; re-check with omega memory delete <id> --erase`] : []),
    ...(counts.fileUse > 0 ? [fileUseHint(counts.fileUse, receipts, storePath)] : []),
    ...(counts.rest > 0 ? [`${counts.rest} receipt(s) read verified=false: each receipt names its cause; re-check with omega memory delete <id> --erase`] : [])
  ];
}

// ---- the stores one erase covers ----

/** One store of an erase, with the records and blocks the selection names in it. */
interface EraseTarget {
  readonly storePath: string;
  readonly store: FileMemoryStore;
  readonly records: readonly MemoryRecord[];
  readonly blocks: readonly MemoryBlock[];
}

/**
 * The stores an erase reads: `--store` alone when it is given, else every store memory goes to by default in this directory. Those
 * are `omega memory put` and `list`'s, `omega memory ingest`'s, the chat's (the same file unless another state directory is configured), and the files the chat's configuration routes
 * memory to. Only files that exist are opened; when there is none, the names stay for the refusal. The erase and its later check use none with `left`.
 */
async function openEraseStores(explicit: string | undefined): Promise<readonly OpenedStore[]> {
  if (explicit !== undefined) return [{ storePath: explicit, store: openMemoryFile(explicit) }];
  const [all, migration] = await Promise.all([defaultStorePaths(process.cwd(), process.env, []), import("./user-data-migration.js")]);
  all.push(...(await copiesHere()).folders.flatMap((copy) => all.map((file) => path.relative(".omega", file)).filter((name) => !name.startsWith("..") && !path.isAbsolute(name)).map((name) => path.join(copy, name))).filter((file) => !all.some((one) => realPlace(path.resolve(one)) === realPlace(file))));
  const present = all.filter((file) => existsSync(file));
  for (const file of present) {
    if (memoryLeftNotice(file, process.env) === undefined && migration.needsPlaintextMemoryMigration(file, process.env)) await migration.ensureMemoryStoreMigrated(file, { env: process.env, heldUse: () => "read-only", notice: (line) => { process.stderr.write(`${line}\n`); } });
  }
  return (present.length > 0 ? present : all).map((storePath) => openDefaultStore(storePath, migration.needsPlaintextMemoryMigration));
}

/** Where each receipt goes: `<id>.json`, or `<id>.2.json` when another store of the same erase holds that id too. */
function receiptFileNames(receiptDir: string): (id: string) => string {
  const used = new Map<string, number>();
  return (id) => {
    const count = (used.get(id) ?? 0) + 1;
    used.set(id, count);
    return path.join(receiptDir, count === 1 ? `${id}.json` : `${id}.${count}.json`);
  };
}

/** One receipt against several stores: it verifies when it verifies against each of them. */
function mergeRechecks(results: readonly MemoryDeletionReceiptRecheck[]): MemoryDeletionReceiptRecheck {
  return {
    ...results[0]!,
    idPresent: results.some((result) => result.idPresent),
    heldBy: [...new Set(results.flatMap((result) => result.heldBy))],
    operationsHolding: results.reduce((sum, result) => sum + result.operationsHolding, 0),
    digestCompared: results.every((result) => result.digestCompared),
    physicalResidual: results.some((result) => result.physicalResidual),
    verified: results.every((result) => result.verified)
  };
}

// ---- the original files an ingest saved ----

/**
 * Erases (or, in a dry run, lists) the original files of the selected records. Whether another memory uses one is read from the
 * default stores too when `--store` names one store, because they share the vault.
 */
function eraseSelectedMedia(targets: readonly EraseTarget[], explicit: string | undefined, dryRun: boolean, leftStores: readonly OpenedStore[] = []): Promise<readonly ErasedMediaFile[]> {
  const records = targets.flatMap((target) => target.records);
  return eraseMediaFiles({
    root: process.cwd(),
    records,
    storePaths: targets.map((target) => target.storePath),
    stores: async () => [...targets, ...(explicit !== undefined ? await openEraseStores(undefined) : leftStores)].map(({ store }) => store),
    mayName: (record) => records.some((target) => couldOwn(record, target)),
    dryRun
  });
}

/** Why a receipt with a kept original file is not verified, and what to do. */
const KEPT_FILE_HINT = "verified=false: an original file named above is kept; erase the memory that uses it, or delete the file yourself when nothing needs it";

/**
 * The original files of the one record `omega memory delete <id> --erase` handled, by the rules of {@link eraseSelectedMedia}: the
 * receipt with `mediaFiles`, which reads `verified: false` while a file is kept, and the lines for the screen. `before` is the record
 * as the store held it, or undefined when the id was already gone: a file that lists the id is then looked for all the same, so a
 * second run does not call a kept file erased. A delete that removed nothing touches no file, and one a tenant view refused
 * (`allowed` false) names none.
 */
export async function eraseOriginalFilesOfRecord(erased: MemoryDeletionReceipt, before: MemoryRecord | undefined, store: FileMemoryStore, storePath: string, allowed: boolean): Promise<{
  readonly receipt: MemoryDeletionReceipt;
  readonly receiptJson: JsonObject;
  readonly lines: readonly string[];
  readonly kept: boolean;
  /** For stderr: the copies an upgrade made that still hold the memory. */
  readonly backupLines: readonly string[];
}> {
  const record = before ?? ({ id: erased.recordId } as MemoryRecord);
  const media = allowed && (erased.deleted || before === undefined) ? await eraseSelectedMedia([{ storePath, store, records: [record], blocks: [] }], storePath, false) : [];
  const copies = await eraseBrainCopiesHere(allowed && (erased.deleted || before === undefined) ? [record] : []);
  const keptFile = media.some((file) => !file.erased), backups = backupCopiesLeft(allowed && (erased.deleted || before === undefined) ? [record] : []);
  const kept = keptFile || copies.kept.size > 0 || backups.kept.size > 0;
  const receipt = kept ? { ...erased, verified: false } : erased;
  const summary = kept && !erased.found ? `memory ${erased.recordId} not found (already absent) · VERIFY FAILED ✗` : summarizeMemoryDeletionReceipt(receipt);
  return { receipt, receiptJson: { ...memoryDeletionReceiptToJson(receipt), ...mediaBody(media), ...brainCopiesBody(copies), ...backupCopiesBody(backups) }, backupLines: backups.lines, lines: [summary, ...mediaLines(media, true), ...copies.lines, ...(keptFile ? [KEPT_FILE_HINT] : []), ...(copies.kept.size > 0 ? [KEPT_COPY_HINT] : [])], kept };
}

/**
 * The `mediaFiles` field of the `--json` answer and of a receipt, or nothing when no original file belongs to the records: per
 * folder and outcome, how many files. It never holds a file name: that is the hash of the content, so a stored receipt could
 * confirm later what the file was.
 */
function mediaBody(files: readonly ErasedMediaFile[]): { readonly mediaFiles?: JsonObject[] } {
  const groups = new Map<string, readonly ErasedMediaFile[]>();
  for (const media of files) {
    const key = JSON.stringify([path.dirname(media.file), media.erased, media.reason]);
    groups.set(key, [...(groups.get(key) ?? []), media]);
  }
  const mediaFiles = [...groups.values()].map((group) => ({
    folder: path.dirname(group[0]!.file),
    files: group.length,
    recordIds: [...new Set(group.flatMap(({ recordIds }) => recordIds))],
    erased: group[0]!.erased,
    ...(group[0]!.reason !== undefined ? { reason: group[0]!.reason } : {})
  }));
  return mediaFiles.length > 0 ? { mediaFiles } : {};
}

/** The original files on the screen, each `erased`, `NOT erased: <why>` or, in a dry run, `would be erased`: every kept one, and the first three others. */
function mediaLines(files: readonly ErasedMediaFile[], verbose: boolean): string[] {
  const rows = files.filter((media, index) => verbose || index < SHOWN || media.reason !== undefined);
  return [
    ...rows.map(({ file, erased, reason }) => `  original file ${erased ? `in ${shown(path.dirname(file))}/` : shown(file)} ${erased ? "erased" : reason !== undefined ? `NOT erased: ${reason}` : "would be erased"}`),
    ...(files.length > rows.length ? [`  … ${files.length - rows.length} more original files (all with --verbose)`] : [])
  ];
}

/** Every file memory goes to by default in `cwd`, whether it exists or not: relative to `cwd` when it is in it. `args` can name another chat store. */
async function defaultStorePaths(cwd: string, env: NodeJS.ProcessEnv, args: readonly string[]): Promise<string[]> {
  const [{ resolveMemoryStorePath }, { loadChatConfig }, { withConfiguredChatStateDirectory }] = await Promise.all([import("./chat/memory-store-path.js"), import("./chat/config.js"), import("./chat/state-directory.js")]);
  const config = loadChatConfig(cwd, env);
  const routes = config.memory?.backends ?? [];
  env = withConfiguredChatStateDirectory({ env }, cwd, config.stateDir).env;
  const files = [DEFAULT_STORE, CHAT_STORE, resolveMemoryStorePath([], cwd, env), resolveMemoryStorePath(args, cwd, env), ...routes.map((route) => route.path)];
  return [...new Set(files.map((file) => path.resolve(cwd, file)))].map((file) => {
    const relative = path.relative(cwd, file);
    return relative.startsWith("..") ? file : relative;
  });
}

// ---- the original files of what a chat forgets ----

/** What a chat says under a kept original file. */
const FORGET_KEPT_FILE_HINT = "  The original file named above is kept. Erase the memory that uses it, or delete the file yourself when nothing needs it.";
/** What a chat says when `/forget undo` cannot bring everything back. */
const FORGET_ERASED_FILE_HINT = "  /forget undo restores the memory, not an erased original file.";

/**
 * The original files of the memories a chat forgot, by the rules of {@link eraseSelectedMedia}: every default store is read, and the
 * chat's own `memory`, which a host may supply. A chat is no place to upgrade a store file, so one that still needs it is read as it is.
 */
export async function eraseOriginalFilesOfForgotten(forgotten: readonly MemoryRecord[], memory: MemoryStore, place: ChatFilesPlace, dryRun: boolean, leaving = false): Promise<Omit<ForgottenFiles, "copyLines" | "backupLines">> {
  const { workspaceRoot: root, env, args } = place;
  const [storePaths, { needsPlaintextMemoryMigration }] = await Promise.all([defaultStorePaths(root, env, args), import("./user-data-migration.js")]);
  const media = await eraseMediaFiles({
    root,
    records: forgotten,
    storePaths,
    stores: async () => [memory, ...storePaths.map((file) => path.resolve(root, file)).filter((file) => existsSync(file))
      .map((file) => new FileMemoryStore(file, needsPlaintextMemoryMigration(file, env) ? { encryption: false } : {}))],
    mayName: (record) => forgotten.some((target) => couldOwn(record, target)),
    deleted: true, leaving,
    dryRun
  });
  const receipts = new Map<string, JsonObject[]>();
  for (const { id } of forgotten) {
    const { mediaFiles } = mediaBody(media.filter((file) => file.recordIds.includes(id)));
    if (mediaFiles !== undefined) receipts.set(id, mediaFiles);
  }
  const kept = new Set(media.filter((file) => file.reason !== undefined).flatMap((file) => file.recordIds));
  return {
    receipts,
    kept,
    lines: [...mediaLines(media, true), ...(kept.size > 0 ? [FORGET_KEPT_FILE_HINT] : []), ...(media.some((file) => file.reason === undefined) ? [FORGET_ERASED_FILE_HINT] : [])]
  };
}

// ---- the copies of remembered facts in the shared brain ----

/** Why a receipt with a kept copy is not verified, and what to do. */
const KEPT_COPY_HINT = "verified=false: a copy in the shared brain named above is kept; make the file writable and run the erase again";

/** Removes the copies of the erased records from the brains a chat in this directory uses. */
async function eraseBrainCopiesHere(records: readonly MemoryRecord[]): Promise<BrainCopiesErased> {
  if (records.length === 0) return { kept: new Set(), lines: [], files: [] };
  const { eraseBrainCopies } = await import("./chat/forget-brain-copies.js");
  return eraseBrainCopies(records, { workspaceRoot: process.cwd(), args: [], env: process.env });
}

/** The `brainCopies` field of the `--json` answer and of a receipt (`recordId`), or nothing when no copy is left. */
function brainCopiesBody(copies: BrainCopiesErased, recordId?: string): { readonly brainCopies?: JsonObject[] } {
  const files = copies.files.filter((file) => recordId === undefined || (file.recordIds as string[]).includes(recordId))
    .map((file) => (recordId === undefined ? file : { ...file, recordIds: [recordId] }));
  return files.length > 0 ? { brainCopies: files } : {};
}

import { backupCopiesBody, backupCopiesLeft } from "./memory-backup-copies.js"; import type { BrainCopiesErased } from "./chat/forget-brain-copies.js"; import type { ErasedChatSession } from "./chat/trajectory-erasure.js";
import { tuiInputHistoryFilePath } from "./chat/tui/input-history-store.js"; import { storableSessionName } from "./chat/session-name.js"; import { redactSecretsInText } from "@omega/core"; import { environmentSecretValues } from "./connect/known-secret-values.js";

// ---- the user's local trajectories go with the user's saved sessions (chat/trajectory-erasure.ts) ----

type SelectedTrajectories = ReturnType<typeof import("./chat/trajectory-erasure.js")["findUserTrajectories"]> & {
  /** The list of open chats cannot be read, and so many trajectories that name no project stay for that: each may be an open chat's. */
  readonly openChats?: import("./chat/trajectory-erasure.js").UnreadOpenChats & { readonly rows: number };
  /** Files of a chat store that stays do not tell which sessions they hold, and so many trajectories stay for that: each may be of one of these. */
  readonly unclearStore?: UnclearChatStore & { readonly rows: number };
};

/** The user's trajectories, or the file that cannot be read: then nothing is erased, and the refusal names it. */
async function selectTrajectories(userId: string, memoryStorePath: readonly string[], skipUnreadable: boolean): Promise<SelectedTrajectories | { readonly unreadable: string; readonly code: string }> {
  const module = await import("./chat/trajectory-erasure.js");
  try { return module.findUserTrajectories(userId, { memoryStorePath, workspaceRoot: process.cwd(), env: process.env }, { skipUnreadable }); } catch (error) {
    if (error instanceof module.TrajectoryFileError) return { unreadable: error.file, code: error.code };
    throw error;
  }
}

/** How many saved sessions name the masked form of an id that the store masks (it looks like a key): whose they are is not known. */
async function maskedSessions(module: ChatSessionErasureModule, storePath: string, ownerId: string | undefined): Promise<number> {
  if (ownerId === undefined) return 0;
  const { knownSecretValues, stringifyRedacted } = await import("./connect/known-secret-values.js");
  const masked = JSON.parse(stringifyRedacted(ownerId, await knownSecretValues())) as string; // as the session store masks each string
  if (masked === ownerId) return 0;
  return (await module.listChatSessionRecords(storePath)).filter((record) => module.chatSessionEraseSelects(record, { ownerId: masked })).length;
}

/**
 * The words for trajectories of the erased sessions that are still there: see `countSessionTrajectories`. An erase that names no project
 * (`ofAnyProject`) counts those of every project. `note` notes the sessions they are of, as `/delete` does (chat/deleted-turn-records.ts):
 * once the sessions are gone, a later erase finds these trajectories by that note only.
 */
async function sessionTrajectoriesLeft(transcripts: SelectedTranscripts | undefined, noted: NotedSessions, memoryStorePath: readonly string[], ofAnyProject: boolean): Promise<{ readonly words: string[]; readonly count: number; readonly files: ReadonlySet<string>; note(): Promise<void> }> {
  const files = new Set<string>();
  if (transcripts === undefined) return { words: [], count: 0, files, note: async () => undefined };
  const module = await import("./chat/trajectory-erasure.js"), sessions = [...await sessionsOf(transcripts), ...noted.sessions];
  const note = (left: Iterable<ErasedChatSession>) => async (): Promise<void> => {
    const { noteTurnsLeft } = await import("./chat/deleted-turn-records.js"), looked = sessions.map(module.noteOf), [file, ...others] = transcripts.notes;
    if (file !== undefined) noteTurnsLeft(file, looked, [...left].map(module.noteOf));
    for (const other of others) noteTurnsLeft(other, looked, []);
  };
  try {
    const left = new Set<ErasedChatSession>(), count = module.countSessionTrajectories(sessions, { memoryStorePath, workspaceRoot: process.cwd(), env: process.env }, { ofAnyProject, stays: (session) => left.add(session), inFile: (file) => files.add(file) });
    return { words: count === 0 ? [] : [`${trajectoryWords(count)} (records of past turns) of the erased chat sessions`], count, files, note: note(left) };
  } catch (error) {
    if (error instanceof module.TrajectoryFileError) return { words: [`the records of past turns in ${shown(error.file)}, which cannot be read (${error.code})`], count: 0, files, note: note(sessions) };
    throw error;
  }
}

type NotedSessions = ReturnType<typeof import("./chat/trajectory-erasure.js")["findNotedSessions"]>;

/** The sessions an earlier erase or `/delete` removed and had to leave trajectories of, as far as `selection` would take them if they were still saved. */
async function selectNotedSessions(selection: MemoryEraseSelection, transcripts: SelectedTranscripts | undefined, memoryStorePath: readonly string[]): Promise<NotedSessions> {
  if (transcripts === undefined) return { sessions: [], unread: [] };
  const [{ readTurnsLeft, userKey }, { CHAT_SESSION_METADATA_KEY }, { CHAT_SESSION_USER_METADATA_KEY }, { indexedSession, sessionIsOfProject }, { trajectorySessionId, trajectoryUserId }] = await Promise.all([import("./chat/deleted-turn-records.js"), import("./chat/session-controls.js"), import("./chat/chat-user-id.js"), import("./chat/session-project.js"), import("./chat/trajectdb-bridge.js")]);
  const ownerId = ownField(selection, "ownerId"), names = ownField(selection, "sessionIds"), wanted = { ...selection, ...(names !== undefined ? { sessionIds: names.flatMap((id) => [id, trajectorySessionId(id)]) } : {}) };
  // A note has a hash of the user, which is enough to compare it: with none, and with the user of `--user`.
  const userOf = (key: string): string | undefined => key === userKey(undefined) ? undefined : ownerId !== undefined && key === userKey(trajectoryUserId(ownerId)) ? ownerId : key;
  const notes = transcripts.notes.flatMap((file) => readTurnsLeft(file).filter(({ name, user, project }) => {
    const { metadata } = indexedSession(project === undefined ? {} : { projectKey: project }), userId = userOf(user);
    const record = { metadata: { ...metadata, [CHAT_SESSION_METADATA_KEY]: name, ...(userId !== undefined ? { [CHAT_SESSION_USER_METADATA_KEY]: userId } : {}) } } as unknown as SelectedStore["records"][number];
    return splitSelected(transcripts.module, file, [record], wanted, transcripts.project, sessionIsOfProject).records.length > 0;
  }));
  return (await import("./chat/trajectory-erasure.js")).findNotedSessions(notes, { memoryStorePath, workspaceRoot: process.cwd(), env: process.env });
}

/** The words for the rows an earlier release stored under a masked name (an id that looks like a key, or is very long): they stay. */
function maskedTrajectoryWords(masked: number): string {
  return `${trajectoryWords(masked)} (records of past turns) saved under a masked user name`;
}

function trajectoryWords(count: number): string {
  return `${count} trajector${count === 1 ? "y" : "ies"}`;
}

function trajectoriesBody(trajectories: SelectedTrajectories | undefined, erased: number, masked = trajectories?.masked ?? 0, failed: readonly import("./chat/trajectory-erasure.js").TurnFileLeft[] = trajectories?.unread ?? []): JsonObject {
  return trajectories === undefined ? {} : { ...(Math.max(trajectories.rows, erased) > 0 ? { trajectoriesMatched: Math.max(trajectories.rows, erased), trajectoriesErased: erased } : {}), ...(masked > 0 ? { trajectoriesOfMaskedNames: masked } : {}), ...(failed.length > 0 ? { trajectoryFilesFailed: failed.map(({ file, code, lines, mayBeErased }) => ({ file, code, ...(lines !== undefined ? { lines: [...lines] } : {}), ...(mayBeErased !== undefined ? { mayBeErased: [...mayBeErased] } : {}) })) } : {}), ...(trajectories.openChats !== undefined ? { openChatsUnread: { file: trajectories.openChats.file, code: trajectories.openChats.code, trajectories: trajectories.openChats.rows } } : {}), ...(trajectories.unclearStore !== undefined ? { chatStoreUnread: { ...(trajectories.unclearStore.store !== undefined ? { store: trajectories.unclearStore.store } : {}), files: [...trajectories.unclearStore.files], trajectories: trajectories.unclearStore.rows } } : {}) };
}
// ---- so do the user's scheduled tasks (chat/scheduled-task-erasure.ts); without --user they stay, and the last line counts them ----
type SelectedScheduledTasks = ReturnType<typeof import("./chat/scheduled-task-erasure.js")["findUserScheduledTasks"]> & { readonly others: number };
async function selectScheduledTasks(userId: string | undefined, memoryStorePath: readonly string[]): Promise<SelectedScheduledTasks | { readonly unreadable: string; readonly code: string }> {
  const module = await import("./chat/scheduled-task-erasure.js"), options = { memoryStorePath, workspaceRoot: process.cwd() };
  try {
    return userId === undefined
      ? { count: 0, erase: () => ({ count: 0, failed: [] }), left: undefined, others: module.countScheduledTasks(options) }
      : { ...module.findUserScheduledTasks(userId, options), others: 0 };
  } catch (error) {
    if (error instanceof module.ScheduledTaskFileError) return { unreadable: error.file, code: error.code };
    throw error;
  }
}
/** The words for the user's tasks in a file behind a link out of a folder nobody has trusted: they belong to the project it lies in. */
function scheduledTasksLeft(tasks: SelectedScheduledTasks | undefined): string[] {
  const left = tasks?.left;
  return left === undefined ? [] : [`${left.count === undefined ? "any scheduled tasks" : scheduledTaskWords(left.count)} in ${shown(left.file)}, which a link leads out of this project`];
}
function scheduledTaskWords(count: number): string {
  return `${count} scheduled task${count === 1 ? "" : "s"}`;
}
function scheduledTasksBody(tasks: SelectedScheduledTasks | undefined, erased: number): JsonObject {
  const matched = Math.max(tasks?.count ?? 0, erased);
  return { ...(matched === 0 ? {} : { scheduledTasksMatched: matched, scheduledTasksErased: erased }), ...(tasks?.left !== undefined ? { scheduledTasksLeft: { file: tasks.left.file, ...(tasks.left.count !== undefined ? { count: tasks.left.count } : {}) } } : {}) };
}

// ---- the records of past turns go with a plain `--user` erase too: a later chat of that user is given them again ----
/**
 * The trajectories this erase takes: every one of `--user`, and with `--transcripts` those of the other selected chat sessions. Rows
 * name no organization, so `--org-id` takes none. With `skipUnreadable` a file that cannot be read does not stop the erase; it is
 * named, and the exit status is 3. So is one that can hold trajectories of the `noted` sessions; with nothing else to erase, the erase stops there.
 */
async function selectPastTurns(selection: MemoryEraseSelection, transcripts: SelectedTranscripts | undefined, noted: NotedSessions, memoryStorePath: readonly string[], skipUnreadable: boolean): Promise<SelectedTrajectories | { readonly unreadable: string; readonly code: string } | undefined> {
  const found = await findPastTurns(selection, transcripts, noted.sessions, memoryStorePath, skipUnreadable), [first] = noted.unread;
  if (first === undefined || (found !== undefined && "unreadable" in found)) return found;
  if ((found?.rows ?? 0) === 0 && transcripts?.records.length === 0) return { unreadable: first.file, code: first.code };
  const all = (files: SelectedTrajectories["unread"] = []) => [...files, ...noted.unread.filter(({ file }) => !files.some((known) => known.file === file))];
  return {
    rows: 0, masked: 0, ...found, unread: all(found?.unread),
    erase() {
      const done = found?.erase() ?? { rows: 0, masked: 0, failed: [] };
      return { ...done, failed: all(done.failed) };
    }
  };
}

async function findPastTurns(selection: MemoryEraseSelection, transcripts: SelectedTranscripts | undefined, noted: readonly ErasedChatSession[], memoryStorePath: readonly string[], skipUnreadable: boolean): Promise<SelectedTrajectories | { readonly unreadable: string; readonly code: string } | undefined> {
  const ownerId = ownField(selection, "ownerId");
  if (ownField(selection, "orgId") !== undefined) return undefined;
  const ofUser = ownerId === undefined ? undefined : await selectTrajectories(ownerId, memoryStorePath, skipUnreadable);
  if (ofUser !== undefined && "unreadable" in ofUser) return ofUser;
  const folder = transcripts?.folder;
  const [{ findFolderTrajectories }, { trajectoryUserId }] = await Promise.all([import("./chat/trajectory-erasure.js"), import("./chat/trajectdb-bridge.js")]);
  const sessions = transcripts === undefined || folder === undefined ? [] : [...await sessionsOf(transcripts), ...noted].filter(({ userId, note }) => ownerId === undefined || userId !== (note === undefined ? ownerId : trajectoryUserId(ownerId)));
  if (folder === undefined || sessions.length === 0) return ofUser;
  const { sessions: marked, unread, unclear } = await withShared(transcripts!, sessions, folder), places = { memoryStorePath, workspaceRoot: process.cwd(), env: process.env };
  // A noted session is gone: of its rows none goes when a chat of that name can be open now, also none that names the project.
  const find = (as: Partial<ErasedChatSession>) => findFolderTrajectories(marked.map((session) => ({ ...session, ...as, ...(as.shared === true && session.note !== undefined ? { held: true } : {}) })), folder, places);
  const asListed = find({}), asOpen = unread === undefined ? asListed : find({ shared: true }), ofSessions = unclear === undefined ? asOpen : find({ held: true });
  const doubts = { ...(unread !== undefined && asListed.rows > asOpen.rows ? { openChats: { ...unread, rows: asListed.rows - asOpen.rows } } : {}), ...(unclear !== undefined && asOpen.rows > ofSessions.rows ? { unclearStore: { ...unclear, rows: asOpen.rows - ofSessions.rows } } : {}) };
  if (ofUser === undefined) return { ...ofSessions, ...doubts };
  return {
    ...doubts,
    rows: ofUser.rows + ofSessions.rows, masked: ofUser.masked, unread: [...ofUser.unread ?? [], ...(ofSessions.unread ?? []).filter(({ file }) => !ofUser.unread?.some((known) => known.file === file))],
    erase() {
      const user = ofUser.erase(), rest = ofSessions.erase();
      return { rows: user.rows + rest.rows, masked: user.masked, failed: [...user.failed, ...rest.failed] };
    }
  };
}

/** The project folder whose chats save their sessions in `storePath`, or undefined when the path does not tell it. */
async function sessionFolder(storePath: string): Promise<string | undefined> {
  const file = path.resolve(storePath);
  const { stores, linked } = await usualChatStores(process.cwd()), usual = [...stores, ...linked];
  if (usual.some((store) => path.resolve(store) === file)) return process.cwd();
  if (path.basename(path.dirname(file)) === ".omega") return path.dirname(path.dirname(file));
  return usual.some((store) => isSameChatStore(store, file)) ? process.cwd() : undefined;
}

/**
 * Notes of each session whether one that stays has its id and may have its user, or a chat of that name is open in the folder.
 * Two projects of one folder can each have a session `s1`, and an open chat may save elsewhere. A trajectory of an earlier release
 * names no project: whose it is is not known then, so it stays and the last line counts it. With `unread` any of them may be open. A chat of these stores that cannot be read, and that no list names, can have any name too.
 * Of a session with a `note`, which is gone, no row goes then: they can all be those of the other session.
 */
async function withShared(transcripts: SelectedTranscripts, sessions: readonly ErasedChatSession[], folder: string): Promise<{ readonly sessions: ErasedChatSession[]; readonly unread?: import("./chat/trajectory-erasure.js").UnreadOpenChats | undefined; readonly unclear?: UnclearChatStore | undefined }> {
  const [{ isMaskedInStore, openSessionNames }, { projectKeyOfRef }] = await Promise.all([import("./chat/trajectory-erasure.js"), import("./chat/session-project.js")]), { module, stores } = transcripts;
  const others = (await Promise.all(stores.map(async ({ storePath, records }) => (await module.listChatSessionRecords(storePath)).filter(({ id }) => !records.some((record) => record.id === id))))).flat();
  const { listed, isAnyChat } = await unreadChatsHere(transcripts), kept = await sessionsOf({ module, records: [...others, ...listed] }), { sessions: elsewhere, unclear } = await sessionsElsewhere(transcripts), { names, unread } = openSessionNames(folder, process.env), open = new Set(names);
  const mayBe = (other: ErasedChatSession, { sessionId, userId }: ErasedChatSession): boolean => other.sessionId === sessionId && (other.userId === userId || (userId !== undefined && other.userId !== undefined && isMaskedInStore(other.userId)));
  const mayShareProject = (other: ErasedChatSession, { project }: ErasedChatSession): boolean => other.project === undefined || project === undefined || projectKeyOfRef(other.project) === projectKeyOfRef(project);
  const mayBeSame = (others: readonly ErasedChatSession[], session: ErasedChatSession): boolean => others.some((other) => mayBe(other, session) && mayShareProject(other, session));
  return { unread, unclear, sessions: sessions.map((session) => ({ ...session, shared: session.shared === true || isAnyChat || open.has(session.sessionId) || [...kept, ...elsewhere].some((other) => mayBe(other, session)), held: mayBeSame(elsewhere, session) || (session.note !== undefined && (session.held === true || isAnyChat || open.has(session.sessionId) || mayBeSame(kept, session))) })) };
}

/** The words for the trajectories that stay because the list of open chats cannot be read. */
function openChatWords({ file, code, rows }: NonNullable<SelectedTrajectories["openChats"]>): string {
  return `${trajectoryWords(rows)} (records of past turns), which may be an open chat's: the list of open chats in ${shown(file)} cannot be read (${code})`;
}

/** The selected sessions, as a trajectory names them. */
async function sessionsOf(transcripts: Pick<SelectedTranscripts, "module" | "records">): Promise<ErasedChatSession[]> {
  const [{ CHAT_SESSION_USER_METADATA_KEY }, { sessionProjectRef }, { isMaskedInStore }] = await Promise.all([import("./chat/chat-user-id.js"), import("./chat/session-project.js"), import("./chat/trajectory-erasure.js")]);
  return transcripts.records.map((record) => {
    const user = ownField(record.metadata ?? {}, CHAT_SESSION_USER_METADATA_KEY), project = sessionProjectRef(record);
    return { sessionId: transcripts.module.chatSessionMatch(record).sessionId, userId: typeof user === "string" && user.length > 0 ? user : undefined, ...(project !== undefined && isMaskedInStore(project) ? { shared: true } : { project }) }; // a masked project cannot be compared: its rows stay and are counted
  });
}

/** With `--org-id`, the user's trajectories stay, because they name no organization, and so they do when no store is there (`unknownStore`): the answer counts them. */
async function pastTurnsOfUserLeft(selection: MemoryEraseSelection, memoryStorePath: readonly string[], unknownStore = false): Promise<string[]> {
  const ownerId = ownField(selection, "ownerId"), ofAnyOrg = ownField(selection, "orgId") !== undefined;
  if (ownerId === undefined || (!ofAnyOrg && !unknownStore)) return [];
  const { findUserTrajectories } = await import("./chat/trajectory-erasure.js");
  const { rows } = findUserTrajectories(ownerId, { memoryStorePath, workspaceRoot: process.cwd(), env: process.env }, { skipUnreadable: true });
  return rows === 0 ? [] : [`${trajectoryWords(rows)} (records of past turns) of this user${ofAnyOrg ? ", which name no organization" : ""}`];
}

/** The addresses of the TrajectDB servers that may have copies of past turns. Omega cannot erase there. */
async function pastTurnServers(memoryStorePath: readonly string[]): Promise<string[]> {
  const { trajectoryServers } = await import("./chat/trajectory-erasure.js");
  return trajectoryServers({ memoryStorePath, workspaceRoot: process.cwd(), env: process.env });
}

/** The copies a chat made of a session at the person's request: shared pages and tasks handed over. They name the session, not the user, so the last line counts them. */
async function sessionCopiesLeft(transcripts: SelectedTranscripts | undefined): Promise<string[]> {
  const folder = transcripts === undefined || transcripts.records.length === 0 ? undefined : transcripts.folder;
  if (transcripts === undefined || folder === undefined) return [];
  const [{ chatSharesDir, listChatShares, redactForShare }, { fileSessionHandoffStore, resolveSessionHandoffStorePath }] = await Promise.all([import("./chat/share-surface.js"), import("./chat/session-handoff.js")]);
  const erased = new Set((await sessionsOf(transcripts)).map(({ sessionId }) => sessionId));
  // A session with an id that looks like a key is saved under a hash of it, by an earlier release masked: then it goes by its record id,
  // and any copy with such an id may be of it. A share and a handed-over task hold the id as typed.
  const savedMasked = [...erased].some((sessionId) => sessionId.startsWith("durable_run_"));
  const isErased = (copy: { readonly sessionId: string }): boolean => erased.has(copy.sessionId) || erased.has(storableSessionName(copy.sessionId)) || (savedMasked && redactForShare(copy.sessionId) !== copy.sessionId);
  const pages = listChatShares(folder).filter(isErased).length, { records, chainOk } = fileSessionHandoffStore(folder).load(), tasks = records.filter(isErased).length;
  return [
    ...(pages > 0 ? [`${pages} shared page${pages === 1 ? "" : "s"} of a session with an erased id (/share revoke <id> in the chat removes one)`] : []),
    ...(isUnreadableJson(path.join(chatSharesDir(folder), "index.json")) ? ["any shared pages (.omega/shares/index.json cannot be read)"] : []),
    ...(tasks > 0 ? [`${tasks} task${tasks === 1 ? "" : "s"} handed over from one with /offload or /cloud (.omega/handoff-runs.json)`] : []),
    ...(tasks === 0 && (!chainOk || isUnreadableJson(resolveSessionHandoffStorePath(folder))) ? ["any tasks handed over with /offload or /cloud (.omega/handoff-runs.json cannot be read)"] : [])
  ];
}

/** Whether a file is there and cannot be read as JSON. */
function isUnreadableJson(file: string): boolean {
  try {
    JSON.parse(readFileSync(file, "utf8"));
    return false;
  } catch (error) {
    return !(error instanceof Error && ownField(error as NodeJS.ErrnoException, "code") === "ENOENT");
  }
}

/** The last line's words for the servers: the first three addresses, and how many more. `--json` has them all. */
function serverCopyWords(servers: readonly string[]): string[] {
  if (servers.length === 0) return [];
  const one = servers.length === 1, more = servers.length - 3, named = servers.filter((_, index) => index < 3).map(shown).join(", ");
  return [`any copies of past turns sent to the TrajectDB server${one ? "" : "s"} at ${named}${more > 0 ? ` and ${more} more (--json names them)` : ""}, which only whoever runs ${one ? "that server" : "those servers"} can remove`];
}

// ---- the rest of the shared brain: what a society learned from a message, and what cannot be matched (society/brain-store.ts) ----
type BrainTraces = Awaited<ReturnType<typeof import("./society/brain-store.js")["findBrainTraces"]>>;

/** What the brains hold of the selected records and sessions. `eraseNotes` takes the notes and answers what is there afterwards, read from the files. */
async function selectBrainTraces(records: readonly MemoryRecord[], transcripts: SelectedTranscripts | undefined, sessionIds: readonly string[]): Promise<{ readonly found: BrainTraces; eraseNotes(): Promise<BrainTraces & { readonly erased: number }> }> {
  const [{ brainDirsOf, eraseBrainNotes, findBrainTraces }, { restoreTranscript }] = await Promise.all([import("./society/brain-store.js"), import("./chat/session-controls.js")]);
  const ofRecords = records.flatMap((record) => {
    const sessionId = ownField(record, "sessionId") ?? ownField(record.metadata ?? {}, "sessionId"); // a fact or a summary of the project names its session in the metadata
    return typeof sessionId === "string" ? [{ sessionId, text: contentText(record.content) }] : [];
  });
  const ofSessions = (transcripts?.records ?? []).flatMap((record) => {
    const { sessionId } = transcripts!.module.chatSessionMatch(record);
    return restoreTranscript(record).filter(({ role }) => role === "user").map(({ content }) => ({ sessionId, text: typeof content === "string" ? content : JSON.stringify(content) }));
  });
  const said = [...ofRecords, ...ofSessions], dirs = brainDirsOf([], { workspaceRoot: process.cwd(), env: process.env });
  const erased = { facts: records, said, sessionIds: [...new Set([...sessionIds, ...said.map(({ sessionId }) => sessionId), ...(transcripts?.matches ?? []).map(({ sessionId }) => sessionId)])] };
  const found = await findBrainTraces(dirs, erased);
  return {
    found,
    async eraseNotes() {
      const failed = await eraseBrainNotes(found), after = await findBrainTraces(dirs, erased);
      const erasedIn = [...found.matchedIn].map(([file, count]) => Math.max(0, count - (after.matchedIn.get(file) ?? count))); // a file that cannot be read any more counts as nothing erased
      return { ...after, erased: erasedIn.reduce((sum, count) => sum + count, 0), failed: [...after.failed, ...failed.filter(({ file }) => !after.failed.some((known) => known.file === file))] };
    }
  };
}

function brainEntryWords(count: number): string {
  return `${count} ${count === 1 ? "entry" : "entries"} of the shared brain`;
}

/** What stays in the brain, and where. Nothing there names a person, so whoever wants all of it gone deletes the files. */
function brainLeftWords({ matched, ofSessions, unnamed, hashed, files, failed }: BrainTraces, afterErase = false): string[] {
  const kept = [
    ...(ofSessions > 0 ? [`${brainEntryWords(ofSessions)} that ${ofSessions === 1 ? "names" : "name"} a session with an erased id`] : []),
    ...(unnamed > 0 ? [`${brainEntryWords(unnamed)} with the same words and no session`] : []),
    ...(hashed > 0 ? [`${hashed} checked answer${hashed === 1 ? "" : "s"} or task split${hashed === 1 ? "" : "s"} of that brain, which name${hashed === 1 ? "s" : ""} no person or session`] : [])
  ];
  return [
    ...(afterErase && matched > 0 ? [`${brainEntryWords(matched)} that could not be erased`] : []),
    ...kept.map((words, at) => at < kept.length - 1 ? words : `${words} (in ${files.map(shown).join(", ")}; delete ${files.length === 1 ? "that file" : "those files"} to remove all of them)`),
    ...failed.map(({ file, code }) => `the shared brain in ${shown(file)}, which cannot be read or changed (${code})`)
  ];
}

function brainTracesBody({ ofSessions, unnamed, hashed, files, failed, matched }: BrainTraces, erased: number, found = matched): JsonObject {
  return {
    ...(found > 0 ? { brainEntriesMatched: found, brainEntriesErased: erased } : {}),
    ...(ofSessions + unnamed + hashed > 0 ? { brainEntriesLeft: { ofSessions, sameWords: unnamed, nameless: hashed, files: [...files] } } : {}),
    ...(failed.length > 0 ? { brainFilesFailed: failed.map(({ file, code }) => ({ file, code })) } : {})
  };
}
import type { ChatSessionReceiptCheck } from "./chat-session-receipt.js";

// ---- memory that a link leads to another project ----

/** A store of an erase. `left`: it lies in another project and nobody named it, so it stays; the line says so. It is read only to see what still uses a file. */
interface OpenedStore {
  readonly storePath: string;
  readonly store: FileMemoryStore;
  readonly left?: string;
}

function openDefaultStore(storePath: string, isClearText: (file: string, env: NodeJS.ProcessEnv) => boolean): OpenedStore {
  const left = memoryLeftNotice(storePath, process.env);
  if (left === undefined) return { storePath, store: openMemoryFile(storePath) };
  return { storePath, left, store: new FileMemoryStore(storePath, isClearText(storePath, process.env) ? { encryption: false } : {}) };
}
import { memoryLeftNotice } from "./project-data-gate.js";

/** Files that do not tell which sessions a chat store holds: some of the store itself, or the user's config file, which can name the folder of one more (no `store`). */
/** The files of the chat stores that cannot be read, as they are now: while one is there, no erase of chats is complete. */
async function unreadChatFiles(transcripts: SelectedTranscripts | undefined): Promise<string[]> {
  return transcripts === undefined ? [] : (await Promise.all(transcripts.stores.map(({ storePath }) => transcripts.module.unreadableStoreFiles(storePath)))).flat();
}

function unreadChatFileWords(files: readonly string[]): string[] {
  if (files.length === 0) return [];
  return [`what is in ${files.slice(0, SHOWN_HOLDERS).map(shown).join(", ")}${files.length > SHOWN_HOLDERS ? ` and ${files.length - SHOWN_HOLDERS} more files of the chat store` : ""}, which cannot be read (check who may read ${files.length === 1 ? "it" : "them"}, then run the same erase again)`];
}

function unreadChatFilesBody(files: readonly string[]): JsonObject {
  return files.length === 0 ? {} : { chatFilesUnread: [...files] };
}

/** The list of the chats in a store. The erase writes it anew when it cannot be read. */
const isChatList = (file: string): boolean => path.basename(file) === "index.json";

/** The sessions of the stores this erase takes from whose own file cannot be read, as a list names them. `isAnyChat`: no list names one, so it can have any name. */
async function unreadChatsHere({ module, stores }: SelectedTranscripts): Promise<{ readonly listed: SelectedStore["records"]; readonly isAnyChat: boolean }> {
  const all = await Promise.all(stores.map(({ storePath }) => module.unreadableChats(storePath)));
  return { listed: all.flatMap(({ listed }) => listed), isAnyChat: all.some(({ unknown }) => unknown.length > 0) };
}

interface UnclearChatStore {
  readonly store?: string;
  readonly files: readonly string[];
}

/**
 * The stores that the chats of `folder` save to by themselves: the one in its `.omega`, and the one in the state folder when that is
 * set (`OMEGA_STATE_DIR`, `chat.stateDir`). `unknown` is the user's config file when it cannot be read and nothing else names that folder.
 * Between the two, the copies that `/state move` made of the first ({@link stateCopiesOf}). `shared` is the folder that `OMEGA_CHAT_STATE_DIR` names: every project saves its chats in that one, beside each other. `now` is the store of a chat that is started now.
 */
async function ownChatStores(folder: string): Promise<{ readonly stores: readonly [string, ...string[]]; readonly now: string; readonly shared?: string; readonly unknown?: string }> {
  const [{ readChatConfigScopes }, { resolveChatStateLocation }, { DEFAULT_CHAT_SESSION_STORE }] = await Promise.all([import("./chat/config.js"), import("./chat/state-directory.js"), import("./chat-session-erasure.js")]);
  const { user, diagnostics } = readChatConfigScopes(folder, process.env), { directory, source } = resolveChatStateLocation(folder, process.env, user.stateDir);
  const own = path.relative(process.cwd(), folder) === "" ? DEFAULT_CHAT_SESSION_STORE : path.join(folder, DEFAULT_CHAT_SESSION_STORE), state = path.join(directory, path.basename(own));
  const copies = stateCopiesOf(folder, process.env, directory).folders.map((copy) => path.join(copy, path.basename(own)));
  const unread = source === "workspace" ? diagnostics.find((one) => one.source === "user" && one.file !== undefined && one.path === undefined && (one.code === "invalid-json" || one.code === "invalid-shape"))?.file : undefined;
  const isOwn = path.resolve(own) === path.resolve(state);
  return { stores: isOwn ? [own, ...copies] : [own, ...copies, state], now: isOwn ? own : state, ...(source === "legacy-env" ? { shared: directory } : {}), ...(unread !== undefined ? { unknown: unread } : {}) };
}

/**
 * Every store the chats of `folder` are usually in, for an erase (`chatsToErase`): `linked` are those that a link leads out of the project:
 * they stay, and `left` says so. `beside` are other stores in the same folders: chats that were started with `--session-store`.
 * `shared` are the folders with the chats of several projects, also a `.omega` that is a link: another project can use it too. `notes` are the
 * files beside these stores in which a delete notes the sessions whose past turns it had to leave; the first is that of a chat started now.
 */
async function usualChatStores(folder: string): Promise<{ readonly stores: readonly string[]; readonly linked: readonly string[]; readonly beside: readonly string[]; readonly left: readonly string[]; readonly shared: readonly string[]; readonly notes: readonly string[]; readonly unknown?: string }> {
  const [{ chatsPlace, chatsToErase }, { turnRecordsNoteBeside }, own] = await Promise.all([import("./chat/chats-place.js"), import("./chat/deleted-turn-records.js"), ownChatStores(folder)]);
  const places = own.stores.map((store) => ({ store, ...chatsToErase(store, process.env) }));
  const stores = places.flatMap((place) => place.stores), leadsOut = (store: string): boolean => chatsToErase(store, process.env).left !== undefined;
  const beside = (await Promise.all(own.stores.map(chatStoresBeside))).flat(), linked = [...own.stores, ...beside].filter(leadsOut);
  return {
    stores: stores.filter((store, index) => !stores.some((one, at) => at < index && isSameChatStore(one, store))), linked, beside: beside.filter((store) => !leadsOut(store)),
    left: places.flatMap(({ left, leftFiles }) => left ?? leftFiles ?? []), shared: [...(own.shared === undefined ? [] : [own.shared, ...places.filter(({ store }) => path.dirname(path.resolve(store)) === own.shared).flatMap(({ stores: kept }) => kept).map((store) => path.dirname(store))]), ...stores.filter(isBehindLink).map((store) => path.dirname(store))].map((one) => realPlace(path.resolve(one))), ...(own.unknown !== undefined ? { unknown: own.unknown } : {}),
    notes: [...new Set([chatsPlace(own.now, process.env), ...stores].map((store) => realPlace(path.resolve(turnRecordsNoteBeside(store)))))]
  };
}

/** Whether a chat follows a link to the chats of `store`: its folder, its single file of an early version, or a folder in which it keeps one file per chat. */
function isBehindLink(store: string): boolean {
  const file = path.resolve(store), chats = `${file.replace(/\.json$/u, "")}.v2`;
  return [path.dirname(file), file, chats, path.join(chats, "records")].some((folder) => lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink() === true);
}

/** Whether two paths name one chat store: its single file and the folder with one file per chat are the same. */
function isSameChatStore(one: string, other: string): boolean {
  return realPlace(path.resolve(one)) === realPlace(path.resolve(other)) && chatStoreFolder(one) === chatStoreFolder(other);
}

/** The real path of the folder in which the chat store `store` keeps one file per chat. */
function chatStoreFolder(store: string): string {
  return realPlace(`${path.resolve(store).replace(/\.json$/u, "")}.v2`);
}

/** The other chat stores in the folder of `store`. */
async function chatStoresBeside(store: string): Promise<string[]> {
  const folder = path.dirname(store), place = path.resolve(folder), { readdir } = await import("node:fs/promises");
  const names = (await readdir(place).catch(() => [] as string[])).filter((name) => name.endsWith(".v2") && existsSync(path.join(place, name, "records")));
  return names.map((name) => path.join(folder, `${path.basename(name, ".v2")}.json`)).filter((one) => chatStoreFolder(one) !== chatStoreFolder(store));
}

/** The real path of `file`, or for one that is not there its name in the real path of its folder. */
function realPlace(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    const folder = path.dirname(file);
    return folder === file ? file : path.join(realPlace(folder), path.basename(file));
  }
}

/**
 * The sessions of the stores of this folder that the erase does not take from: one behind a link, one that chats were started with
 * by `--session-store`, and with that flag each usual one. A chat of this folder may have saved there under the project id it has
 * now: rows that name the project can be of such a session too. `unclear` when a file there does not tell which session it holds.
 */
async function sessionsElsewhere({ module, elsewhere, ofOtherProjects, stateFolderUnknown }: SelectedTranscripts): Promise<{ readonly sessions: readonly ErasedChatSession[]; readonly unclear?: UnclearChatStore }> {
  const sessions: ErasedChatSession[] = await sessionsOf({ module, records: ofOtherProjects.flatMap(({ records }) => records) });
  let unclear: UnclearChatStore | undefined = stateFolderUnknown === undefined ? undefined : { files: [stateFolderUnknown] };
  for (const store of elsewhere) {
    const files = await module.unclearChatSessionFiles(store);
    if (files.length > 0) unclear ??= { store, files };
    sessions.push(...await sessionsOf({ module, records: await module.listChatSessionRecords(store) }));
  }
  return { sessions, ...(unclear !== undefined ? { unclear } : {}) };
}

/** The project of `folder`, whose sessions alone `--sessions` takes in the `shared` folders. Undefined when each name is taken: with `--workspace-id`, or where no project shares. */
async function projectOfNames(selection: MemoryEraseSelection, shared: readonly string[], folder: string): Promise<{ readonly id: string; readonly shared: readonly string[] } | undefined> {
  if (shared.length === 0 || ownField(selection, "workspaceId") !== undefined || (ownField(selection, "sessionIds") ?? []).length === 0) return undefined;
  return { id: (await import("./chat/workspace-id.js")).readFolderProjectId(folder), shared };
}

/**
 * The sessions of `store` that the selection takes, and `ofOthers`, which are another project's and stay: those of `splitSelected`, and with `folder` a chat
 * that only `--sessions` names and that names another project, when it was started in a folder that saves its chats here too ({@link folderSharingChat}).
 */
async function selectSessions(module: ChatSessionErasureModule, store: string, selection: MemoryEraseSelection, project: Awaited<ReturnType<typeof projectOfNames>>, folder: string | undefined): Promise<ReturnType<typeof splitSelected>> {
  const saved = await module.listChatSessionRecords(store), projects = await import("./chat/session-project.js"), { records: matched, ofOthers } = splitSelected(module, store, [...saved, ...await module.chatsOnlyInLists(store, saved)], selection, project, projects.sessionIsOfProject);
  if (folder === undefined || ownField(selection, "workspaceId") !== undefined || matched.length === 0) return { records: matched, ofOthers };
  const id = (await import("./chat/workspace-id.js")).readFolderProjectId(folder), stays = new Set<SelectedStore["records"][number]>();
  for (const record of matched) if (namesOtherProject(module, projects, record, selection, id) && await folderSharingChat(record, store, folder) !== undefined) stays.add(record);
  return { records: matched.filter((record) => !stays.has(record)), ofOthers: [...ofOthers, ...stays] };
}

/**
 * The other folder in which the chat of `record` was started, when that folder is still there and saves its chats in `store` too, by a link: the chat is that
 * folder's. Undefined for one started in `folder`, also with `--project`, and when the folder is gone or saves its chats elsewhere now.
 */
async function folderSharingChat(record: SelectedStore["records"][number], store: string, folder: string): Promise<string | undefined> {
  const started = (await import("./chat/session-project.js")).sessionStartFolder(record);
  if (started === undefined || !existsSync(started) || realPlace(path.resolve(started)) === realPlace(path.resolve(folder))) return undefined;
  return (await ownChatStores(started)).stores.some((own) => sharesChats(own, store)) ? started : undefined;
}

/** Whether chats of two stores are in one place: the single file, the folder with one file per chat, or that of the records in it. */
function sharesChats(one: string, other: string): boolean {
  const places = (store: string): string[] => {
    const file = path.resolve(store), folder = `${file.replace(/\.json$/u, "")}.v2`;
    return [file, folder, path.join(folder, "records")].map(realPlace);
  };
  return places(one).some((place, index) => place === places(other)[index]);
}

/**
 * In a shared folder another project can have a session of the same name: one that `--sessions` names, and that is not the user's of `--user`,
 * is taken only when it names `project`. The others are `ofOthers`, also one that names no project.
 */
function splitSelected(module: ChatSessionErasureModule, store: string, saved: SelectedStore["records"], selection: MemoryEraseSelection, project: Awaited<ReturnType<typeof projectOfNames>>, sessionIsOfProject: typeof import("./chat/session-project.js")["sessionIsOfProject"]): { readonly records: SelectedStore["records"]; readonly ofOthers: SelectedStore["records"] } {
  const matched = saved.filter((record) => module.chatSessionEraseSelects(record, selection));
  if (project === undefined || !project.shared.includes(realPlace(path.dirname(path.resolve(store))))) return { records: matched, ofOthers: [] };
  const isTaken = (record: SelectedStore["records"][number]): boolean => module.chatSessionEraseSelects(record, { ...selection, sessionIds: [] }) || sessionIsOfProject(record, project.id);
  return { records: matched.filter(isTaken), ofOthers: matched.filter((record) => !isTaken(record)) };
}

/** The chats of a person that a project keeps, in the folder they were started in. Without that, the project they name, and nothing when only its hash is saved. */
interface PersonsChats {
  readonly folder?: string;
  readonly project?: string;
  readonly sessions: number;
}

/** `--user` takes a person's sessions of every project that saves here. These are the ones that are not of `folder`'s project, nor of the one `--workspace-id` names. */
async function personsChatsElsewhere(module: ChatSessionErasureModule, selection: MemoryEraseSelection, records: SelectedStore["records"], folder: string): Promise<PersonsChats[]> {
  const ownerId = ownField(selection, "ownerId"), named = ownField(selection, "workspaceId");
  if (ownerId === undefined || records.length === 0) return [];
  const [{ readFolderProjectId }, { projectKeyOfRef, sessionMayBeOfProject, sessionProjectRefs, sessionStartFolder }] = await Promise.all([import("./chat/workspace-id.js"), import("./chat/session-project.js")]);
  const own = [readFolderProjectId(folder), ...(named !== undefined ? [named] : [])], found = new Map<string, PersonsChats>();
  for (const record of records) {
    const [project] = sessionProjectRefs(record), started = sessionStartFolder(record);
    if (project === undefined || !module.chatSessionEraseSelects(record, { ownerId }) || own.some((id) => sessionMayBeOfProject(record, id))) continue;
    if (started !== undefined && realPlace(path.resolve(started)) === realPlace(path.resolve(folder))) continue; // started here, with --project
    const place = started !== undefined ? { folder: started } : projectKeyOfRef(project) === project ? {} : { project }, key = JSON.stringify(place);
    found.set(key, { ...place, sessions: (found.get(key)?.sessions ?? 0) + 1 });
  }
  return [...found.values()];
}

/** How many of `records` go though they name another project than `folder`'s ({@link namesOtherProject}). */
async function countOfNamedProjects(module: ChatSessionErasureModule, selection: MemoryEraseSelection, records: SelectedStore["records"], folder: string): Promise<number> {
  if (records.length === 0 || ownField(selection, "workspaceId") !== undefined || (ownField(selection, "sessionIds") ?? []).length === 0) return 0;
  const [{ readFolderProjectId }, projects] = await Promise.all([import("./chat/workspace-id.js"), import("./chat/session-project.js")]), id = readFolderProjectId(folder);
  return records.filter((record) => namesOtherProject(module, projects, record, selection, id)).length;
}

/** Whether only a name in `--sessions` selects `record`, and it names another project than `id`. */
function namesOtherProject(module: ChatSessionErasureModule, { sessionProjectRefs, sessionMayBeOfProject }: typeof import("./chat/session-project.js"), record: SelectedStore["records"][number], selection: MemoryEraseSelection, id: string): boolean {
  return !module.chatSessionEraseSelects(record, { ...selection, sessionIds: [] }) && sessionProjectRefs(record).length > 0 && !sessionMayBeOfProject(record, id);
}

function stateFolderWords(config: string): string {
  return `any chat sessions in a state folder (${shown(config)} cannot be read)`;
}

/** The last line's words for the chats of this folder that the erase did not take: in another store, or in a state folder it could not look up. */
function chatsElsewhereWords(transcripts: SelectedTranscripts | undefined): string[] {
  if (transcripts === undefined) return [];
  return [
    ...transcripts.matchedElsewhere.map(({ store, count }) => `${transcriptWords(count)} in another store (--session-store ${shown(store)})`),
    ...transcripts.ofOtherProjects.map(({ store, records }) => `${transcriptWords(records.length)} of the same name in the store that several projects use, of another project or of one that is not known (run this in that project's folder; --session-store ${shown(store)} takes every one of that name)`),
    ...(transcripts.stateFolderUnknown === undefined || transcripts.isNamed ? [] : [stateFolderWords(transcripts.stateFolderUnknown)])
  ];
}

/** The words for each reason why trajectories stay that could not be checked. The exit status is 3 then. */
function pastTurnsInDoubt(trajectories: SelectedTrajectories | undefined): string[] {
  const { openChats, unclearStore } = trajectories ?? {};
  return [
    ...(openChats === undefined ? [] : [openChatWords(openChats)]),
    ...(unclearStore === undefined ? [] : [`${trajectoryWords(unclearStore.rows)} (records of past turns), which may be of a chat session that stays: ${unclearStore.files.filter((_, index) => index < 3).map(shown).join(", ")}${unclearStore.files.length > 3 ? ` and ${unclearStore.files.length - 3} more` : ""}${unclearStore.store === undefined ? ", which can name a state folder," : ` in the chat store ${shown(unclearStore.store)}`} cannot be read`])
  ];
}

// ---- what another program did with the memory file during the erase ----

const FILE_USE_WORDS = {
  replaced: "another program replaced the memory file while this command ran",
  saving: "a temporary file of another save lies beside the memory file"
} as const;

/** The closing line of `omega memory erase` for `count` such receipts. A second `memory erase` does not select records that are gone, so it names the delete, with the store. */
function fileUseHint(count: number, receipts: readonly MemoryDeletionReceipt[], storePath: string): string {
  const use = receipts.some((receipt) => memoryFileUseDuringErase(receipt) === "replaced") ? "replaced" : "saving";
  const store = shellWord(maskEchoedValue(storePath.replace(TERMINAL_CONTROL, "")));
  return `${count} receipt(s) read verified=false: removed from this file, but not verified: ${FILE_USE_WORDS[use]}. Close the other program, then run omega memory delete <id> --erase --store ${store} for each of these records`;
}

/**
 * The line `omega memory delete <id> --erase` prints under such a receipt, or none for any other receipt. A tenant may not ask about an
 * id that is gone, so a delete with tenant flags (`asTenant`) is checked again by the administrator.
 */
export function fileUseLines(receipt: MemoryDeletionReceipt, asTenant: boolean): string[] {
  const use = memoryFileUseDuringErase(receipt);
  if (use === undefined) return [];
  const known = receipt.deleted ? "Removed from this file" : "Not in this file";
  const again = asTenant ? "run the same command again without the tenant flags and without --tenancy" : "run the same command again";
  return [`${known}, but not verified: ${FILE_USE_WORDS[use]}. Close the other program, then ${again}.`];
}
import { shellWord } from "./deploy-pasteable.js";

// ---- the copies that `/state move` made of this project's state (chat/state-copies.ts) ----
import { stateCopiesOf, type StateCopies } from "./chat/state-copies.js";

/** What an erase says of those copies: `words` for each it cannot tell clean, and a line for a list that the project brought. `memory`, `chats`: no such receipt reads verified. */
interface CopyLeft {
  readonly memory: boolean;
  readonly chats: boolean;
  readonly words: readonly string[];
  readonly brought: readonly string[];
  readonly body: JsonObject;
}

/** The copies of the state of the folder this command runs in, but for the state folder that is set now: the erase reads that one anyway. */
async function copiesHere(): Promise<StateCopies> {
  const [{ readChatConfigScopes }, { resolveChatStateDirectory }] = await Promise.all([import("./chat/config.js"), import("./chat/state-directory.js")]);
  const folder = process.cwd();
  return stateCopiesOf(folder, process.env, resolveChatStateDirectory(folder, process.env, readChatConfigScopes(folder, process.env).user.stateDir));
}

function copyWords({ unchecked, brought }: StateCopies, matched: readonly string[] = [], chats = false): CopyLeft {
  const words = [...matched, ...unchecked.map(({ place, why, isList }) => isList ? `any copy made by /state move (the list of them, ${shown(place)}, ${why})` : `a copy made by /state move in ${shown(place)}, ${why}`)];
  return {
    memory: words.length > 0, chats: chats || unchecked.length > 0, words, brought: brought === undefined ? [] : [`the list of copies in ${shown(brought)} is not one that Omega made, so it was not followed`],
    body: words.length > 0 ? { stateCopiesLeft: words } : {}
  };
}

/** The same for one erase. `--store` and `--session-store` erase from one store only, so what a copy of this folder holds of the selection stays, and is named. */
async function eraseCopyLeft(copies: StateCopies, memory: string | undefined, sessions: string | undefined, transcripts: SelectedTranscripts | undefined, selects: (record: MemoryRecord) => boolean): Promise<CopyLeft> {
  const inCopy = (file: string): boolean => copies.folders.some((copy) => !path.relative(realPlace(copy), realPlace(path.resolve(file))).startsWith(".."));
  const matched: string[] = [];
  if (memory !== undefined && copies.folders.length > 0) {
    for (const { storePath, store } of (await openEraseStores(undefined)).filter((one) => inCopy(one.storePath) && realPlace(path.resolve(one.storePath)) !== realPlace(path.resolve(memory)))) {
      const count = (await store.list()).filter(selects).length;
      if (count > 0) matched.push(`${count} memory record${count === 1 ? "" : "s"} in the copy that /state move made (--store ${shown(storePath)})`);
    }
  }
  // The last line counts these chats already (chatsElsewhereWords).
  return copyWords(copies, matched, sessions !== undefined && (transcripts?.matchedElsewhere ?? []).some(({ store }) => inCopy(store)));
}
