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
import { constants, existsSync, readFileSync } from "node:fs";
import { access, chmod, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  FileMemoryStore,
  memoryDeletionReceiptToJson,
  summarizeMemoryDeletionReceipt,
  verifiablyDeleteMemories,
  verifiablyDeleteMemory,
  type JsonObject,
  type MemoryRecord
} from "@omega/core";
import { MEMORY_ERASE_USAGE } from "./memory-erase-usage.js";
import { maskEchoedValue } from "./environment-variable-name.js";
import { parseStrictFlags, refuseStrictFlags, type StrictFlagTable } from "./strict-flags.js"; import { ownField } from "./own-fields.js";

interface MemoryEraseIo {
  readonly stdout: { write(chunk: string): unknown };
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
    flag === "--sessions" ? value.split(",").map((part) => part.trim()).filter(Boolean) : flag === "--session-id" ? [value] : []))];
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
  const storePath = last("--store") ?? DEFAULT_STORE;
  const receiptDir = last("--receipt-dir") ?? DEFAULT_RECEIPT_DIR;
  const dryRun = switches.has("--dry-run");
  const verbose = switches.has("--verbose");
  const words = selectionWords(selection);
  const store = openMemoryFile(storePath);
  const sessions = new Set(sessionIds);
  const records = (await store.list()).filter((record) => memoryEraseSelects(record, selection, sessions)); const withBlocks = switches.has("--blocks"); const blocks = withBlocks ? (await store.listBlocks()).filter((block) => memoryEraseSelectsBlock(block, selection)) : []; // --blocks
  const transcripts = await selectTranscripts(switches, last("--session-store"), selection);
  if (typeof transcripts === "string") return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_STORE", `The ${transcripts} Nothing was erased.`, "Look at where the link leads, remove it, then run the erase again."), 1);
  const tasks = transcripts !== undefined ? await selectScheduledTasks(ownerId, storePath) : undefined, unknownStore = !existsSync(storePath) && (transcripts?.records.length ?? 0) === 0 && (tasks === undefined || "unreadable" in tasks || tasks.count === 0); const trajectories = unknownStore ? undefined : await selectPastTurns(selection, transcripts, storePath, transcripts === undefined && records.length + blocks.length > 0); if (trajectories !== undefined && "unreadable" in trajectories) return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_TRAJECTORIES", `The records of past turns in ${shown(trajectories.unreadable)} cannot be read (${trajectories.code}). Nothing was erased.`, "Repair or move that file, then erase again."), 1); if (tasks !== undefined && "unreadable" in tasks) return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_SCHEDULED_TASKS", `The scheduled tasks in ${shown(tasks.unreadable)} cannot be read (${tasks.code}). Nothing was erased.`, "Repair or move that file, then erase again."), 1); // --blocks, --transcripts
  if (records.length === 0 && blocks.length === 0 && (transcripts?.records.length ?? 0) === 0 && (trajectories?.rows ?? 0) === 0 && (tasks?.count ?? 0) === 0) {
    return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_NO_RECORDS", `0 records erased: no record in ${shown(path.basename(storePath))}${transcripts !== undefined ? ` and no chat session in ${shown(path.basename(transcripts.storePath))}` : ""} matches (${words}).${transcripts?.left !== undefined ? ` ${transcripts.left}` : ""}${(transcripts?.masked ?? 0) > 0 ? ` ${transcriptWords(transcripts!.masked)} saved under a masked user name may be this user's.` : ""}${(trajectories?.masked ?? 0) > 0 ? ` ${maskedTrajectoryWords(trajectories!.masked)} may be this user's.` : ""}${[...await pastTurnsOfAnyOrg(selection, storePath), ...scheduledTasksLeft(tasks)].map((left) => ` Not erased: ${left}.`).join("")}`, "Check the selector and --store; an omega chat project is --workspace-id <project> with --store .omega/chat-memory.json."), 1);
  }
  const ids = records.map((record) => record.id), storeHint = transcripts === undefined && records.length === 0 && blocks.length === 0 ? [`no record matches in ${shown(path.basename(storePath))}, only records of past turns: check the selector and --store; omega chat keeps its records in .omega/chat-memory.json`] : [], storeHintBody = storeHint.length > 0 ? { hint: storeHint[0]! } : {};
  const header = transcripts === undefined
    ? `erase: ${ids.length} record${ids.length === 1 ? "" : "s"}${withBlocks ? ` and ${blocks.length} block${blocks.length === 1 ? "" : "s"}` : ""} match (${words}) in ${shown(path.basename(storePath))}${memoryEraseKindWords(records)}`
    : `erase: ${ids.length} record${ids.length === 1 ? "" : "s"}${withBlocks ? `, ${blocks.length} block${blocks.length === 1 ? "" : "s"}` : ""} and ${transcriptWords(transcripts.records.length)} match (${words}) in ${shown(path.basename(storePath))} and ${shown(path.basename(transcripts.storePath))}${memoryEraseKindWords(records)}`;
  if (dryRun) {
    const shown = verbose ? ids : ids.slice(0, SHOWN);
    output(io, json, { store: storePath, selection, dryRun: true, matched: ids.length, erased: 0, verified: 0, receiptDir, receipts: [], ...(withBlocks ? { blocksMatched: blocks.length, blocksErased: 0, blocksVerified: 0, blockReceipts: [] } : {}), ...(transcripts !== undefined ? transcriptsBody(transcripts, []) : {}), ...trajectoriesBody(trajectories, 0), ...storeHintBody, ...scheduledTasksBody(tasks, 0) }, [
      header,
      ...shown.map((id) => `  ${id}`), ...moreLine(ids.length - shown.length), ...(verbose ? blocks : blocks.slice(0, SHOWN)).map((block) => `  ${block.id}`), ...moreLine(verbose ? 0 : blocks.length - SHOWN),
      ...(transcripts?.matches ?? []).map((match) => `  ${transcripts!.module.chatSessionMatchLine(match, shownValue)}`), ...transcriptOutputLines(transcripts, verbose),
      ...(trajectories === undefined || trajectories.rows === 0 ? [] : [`  ${trajectoryWords(trajectories.rows)} (records of past turns)`]), ...((trajectories?.masked ?? 0) > 0 ? [`  not in the erase: ${maskedTrajectoryWords(trajectories!.masked)}, which may be this user's`] : []), ...(trajectories?.unread ?? []).map((unread) => `  the records of past turns in ${shownValue(unread.file)} cannot be read (${unread.code})`), ...(tasks === undefined || tasks.count === 0 ? [] : [`  ${scheduledTaskWords(tasks.count)}`]), ...storeHint, ...leftLines(transcripts), ...scheduledTasksLeft(tasks).map((left) => `  not in the erase: ${left}`), "nothing erased (--dry-run)"
    ]);
    return 0;
  }
  const reason = last("--reason") ?? DEFAULT_REASON; requireWritableMemory(store);
  const requestedBy = last("--requested-by") ?? requestedByDefault(selection);
  // The receipt folder is made and checked BEFORE anything is erased, so a folder that cannot take the receipts erases nothing.
  const receiptFiles = new Map(ids.map((id) => [id, path.join(receiptDir, `${id}.json`)]));
  const unsafe = ids.find((id) => path.basename(id) !== id || id === "." || id === ".." || path.dirname(path.resolve(receiptFiles.get(id)!)) !== path.resolve(receiptDir));
  if (unsafe !== undefined) {
    return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_RECEIPT_DIR", "A selected record id is not a plain file name, so its receipt cannot be written inside the receipt folder. Nothing was erased.", "Erase that record with omega memory delete <id> --erase."), 1);
  }
  try {
    await mkdir(receiptDir, { recursive: true });
    await access(receiptDir, constants.W_OK);
  } catch {
    return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_RECEIPT_DIR", `The receipt folder ${shown(receiptDir)} cannot be created or written. Nothing was erased.`, "Pass --receipt-dir with a folder this user can write."), 1);
  }
  const firstPass = ids.length > 0 ? await verifiablyDeleteMemories(store, ids, { reason, requestedBy }) : []; const blockReceipts = await eraseSelectedBlocks(store, blocks, receiptDir, { reason, requestedBy });
  const sessionReceipts = transcripts !== undefined ? await eraseTranscripts(transcripts, receiptDir, { reason, requestedBy }) : [];
  const turns = trajectories?.erase(), trajectoriesErased = turns?.rows ?? 0, plans = tasks?.erase(), tasksErased = plans?.count ?? 0, servers = await pastTurnServers(storePath), pastTurnsLeft = await sessionTrajectoriesLeft(transcripts, storePath); // each receipt that read verified=false is re-checked once, after the whole set is erased.
  const recheck = await recheckUnverified(store, records, firstPass, { reason, requestedBy });
  const receipts = firstPass.map((receipt) => recheck.verified.get(receipt.recordId) ?? heldElsewhereReceipt(receipt, recheck));
  const receiptJson = receipts.map((receipt) => recheck.verified.has(receipt.recordId)
    ? { ...memoryDeletionReceiptToJson(receipt), recheck: true }
    : memoryDeletionReceiptToJson(receipt));
  for (const receipt of receiptJson) {
    const file = receiptFiles.get(String(receipt.recordId)) ?? path.join(receiptDir, `${receipt.recordId}.json`);
    await writeFile(file, `${JSON.stringify(receipt, null, 2)}\n`, { encoding: "utf8", mode: 0o644 });
    await chmod(file, 0o644);
  }
  const erased = firstPass.filter((receipt) => receipt.deleted).length;
  const verified = receipts.filter((receipt) => receipt.verified).length;
  const shownDir = `${shown(receiptDir).replace(/\/+$/u, "")}/`;
  let unverifiedShown = 0;
  const lines = receipts.flatMap((receipt, index) => {
    const show = verbose || index < SHOWN || (!receipt.verified && unverifiedShown++ < SHOWN_UNVERIFIED);
    if (!show) return [];
    return [recheck.verified.has(receipt.recordId) ? `  ${recheckedLine(firstPass[index]!)}` : `  ${summarizeMemoryDeletionReceipt(receipt)}`];
  });
  const held = receipts.length - lines.length;
  const recheckBody = recheck.checked > 0
    ? { recheck: { checked: recheck.checked, verified: recheck.verified.size, heldBy: Object.fromEntries(recheck.heldBy) as JsonObject, ...(recheck.parked.size > 0 ? { parked: [...recheck.parked] } : {}) } }
    : {};
  output(io, json, { store: storePath, selection, dryRun: false, matched: ids.length, erased, verified, receiptDir, receipts: receiptJson, ...recheckBody, ...(withBlocks ? { blocksMatched: blocks.length, blocksErased: blockReceipts.filter((receipt) => receipt.found).length, blocksVerified: blockReceipts.filter((receipt) => receipt.verified).length, blockReceipts } : {}), ...(transcripts !== undefined ? transcriptsBody(transcripts, sessionReceipts) : {}), ...trajectoriesBody(trajectories, trajectoriesErased, turns?.masked, turns?.failed), ...storeHintBody, ...(servers.length > 0 ? { trajectoryServers: servers } : {}), ...scheduledTasksBody(tasks, tasksErased) }, [
    header,
    ...lines, ...blockReceipts.map((receipt, index) => `  ${summarizeMemoryBlockErasure(receipt, blocks[index])}`),
    ...sessionReceipts.map((receipt) => `  ${transcripts!.module.summarizeChatSessionErasure(receipt, shownValue)}`),
    ...(held > 0 ? [`  … ${held} more receipts in ${shownDir}`] : []), ...(trajectoriesErased > 0 ? [`  ${trajectoryWords(trajectoriesErased)} (records of past turns) erased`] : []), ...(turns?.failed ?? []).map((failure) => `  the records of past turns in ${shown(failure.file)} could not be erased (${failure.code})`), ...(tasksErased > 0 ? [`  ${scheduledTaskWords(tasksErased)} erased`] : []), ...(plans?.failed ?? []).map((failure) => `  the scheduled tasks in ${shown(failure.file)} could not be erased (${failure.code})`),
    ...(recheck.checked > 0 ? [`re-checked ${recheck.checked} receipt(s) after the set: ${recheck.verified.size} verified`] : []),
    ...recheck.unverified.map((id) => `  ${heldByLine(id, recheck, firstPass.find((receipt) => receipt.recordId === id))}`),
    `${erased} erased, ${verified} verified · ${withBlocks ? blockCountWords(blockReceipts) : ""}${transcripts !== undefined ? transcripts.module.chatSessionCountWords(sessionReceipts) : ""}${receipts.length + blockReceipts.length + sessionReceipts.length} receipts in ${shownDir}`,
    ...unverifiedHints(receipts, recheck), // one line per cause, from each receipt's own cause; nothing about another owner's records
    ...storeHint, ...leftLines(transcripts), notErasedHereLine(withBlocks, transcripts !== undefined, [...(transcripts?.left !== undefined ? ["the saved chats behind that link"] : []), ...((turns?.failed.length ?? 0) > 0 && !pastTurnsLeft.some((left) => left.includes("cannot be read")) ? ["records of past turns"] : []), ...((transcripts?.masked ?? 0) > 0 ? [`${transcriptWords(transcripts!.masked)} saved under a masked user name, which may be this user's`] : []), ...((turns?.masked ?? 0) > 0 ? [`${maskedTrajectoryWords(turns!.masked)}, which may be this user's`] : []), ...pastTurnsLeft, ...await sessionCopiesLeft(transcripts), ...await pastTurnsOfAnyOrg(selection, storePath), ...serverCopyWords(servers), ...((plans?.failed.length ?? 0) > 0 ? ["scheduled tasks"] : []), ...scheduledTasksLeft(tasks), ...((tasks?.others ?? 0) > 0 ? [`${scheduledTaskWords(tasks!.others)} of this folder`] : [])])
  ]);
  return verified === receipts.length && blockReceipts.every((receipt) => receipt.verified) && sessionReceipts.every((receipt) => receipt.verified) && (turns?.failed.length ?? 0) === 0 && (plans?.failed.length ?? 0) === 0 ? 0 : ERASE_EXIT_UNVERIFIED;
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
 */
async function recheckUnverified(
  store: FileMemoryStore,
  records: readonly MemoryRecord[],
  firstPass: Awaited<ReturnType<typeof verifiablyDeleteMemories>>,
  options: { readonly reason: string; readonly requestedBy: string }
): Promise<MemoryEraseRecheck> {
  const verified = new Map<string, Awaited<ReturnType<typeof verifiablyDeleteMemory>>>();
  const heldBy = new Map<string, readonly string[]>();
  if (firstPass.every((receipt) => receipt.verified && receipt.setErase !== true)) return { checked: 0, verified, unverified: [], heldBy, parked: new Set(), unconfirmed: new Set(), derived: [] };
  const erased = new Map(records.map((record) => [record.id, record]));
  const subjectOf = idsByOwner(records);
  const stillThere = async () => {
    const live = await store.list(undefined, { allTenants: true });
    // A parked (evicted) record is listed without its text, so one in the erased record's workspace or owner counts as a holder.
    const parked = await store.listTombstones({ allTenants: true });
    /** The records that are still there and hold, or may hold, the text of `recordId`. */
    return (recordId: string) => {
      const target = erased.get(recordId);
      if (target === undefined) return { live: [], parked: [] };
      // (fi-security ruling 2026-11-30): a holder counts only when the erasure could own it or it derives from the subject; a record
      // of another owner with no provenance link is that owner's own data, and nothing about it reaches this erase's output.
      const subject = subjectOf(target);
      return {
        live: live.filter((record) => record.id !== recordId && (couldOwn(record, target) || derivedFrom(record, subject)) && holdsErasedText(record, target)),
        parked: parked.filter((tombstone) => tombstone.id !== recordId && couldOwn(tombstone, target) && samePlace(tombstone, target)).map((tombstone) => tombstone.id)
      };
    };
  };
  const afterSet = await stillThere();
  const anyAfterSet = (recordId: string) => { const found = afterSet(recordId); return found.live.length + found.parked.length > 0; };
  const pending = [...new Set(firstPass.filter((receipt) => !receipt.verified || (receipt.setErase === true && anyAfterSet(receipt.recordId))).map((receipt) => receipt.recordId))];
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

/** The receipt line of a re-check that verified: the first pass's id and keyed digest prefix, then the verdict. */
function recheckedLine(first: Awaited<ReturnType<typeof verifiablyDeleteMemory>>): string {
  return [
    `memory ${first.recordId} ${first.deleted ? "erased" : "NOT erased"}`,
    ...(first.contentSha256 !== undefined ? [`sha256=${first.contentSha256.slice(0, 12)}…`] : []),
    "re-checked after the set",
    "verified ✓"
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

/** `requestedBy` when `--requested-by` is not given: the selector named (the owner, else the workspace, else the sessions). */
function requestedByDefault(selection: MemoryEraseSelection): string {
  if (selection.ownerId !== undefined) return selection.ownerId;
  if (selection.workspaceId !== undefined) return `workspace:${selection.workspaceId}`;
  return `sessions:${(selection.sessionIds ?? []).join(",")}`;
}

function output(io: MemoryEraseIo, json: boolean, body: unknown, lines: readonly string[]): void {
  io.stdout.write(json ? `${JSON.stringify(body, null, 2)}\n` : `${lines.join("\n")}\n`);
}
// (S8): `--blocks`, appended so no line above moves. Each selected block (its owner is --user, or its workspace is
// --workspace-id) is erased with verifiablyEraseMemoryBlock after the records, and its receipt is written to <receipt-dir>/<blockId>.json.
import { eraseMemoryBlockWithReceipt, memoryBlockShortIdOf, memoryEraseSelectsBlock, summarizeMemoryBlockErasure, writeMemoryBlockReceipt } from "./memory-block-erasure.js"; import { openMemoryFile, requireWritableMemory } from "./project-memory-store.js";
import type { MemoryBlock, MemoryBlockErasureReceipt } from "@omega/memory";

async function eraseSelectedBlocks(store: FileMemoryStore, blocks: readonly MemoryBlock[], receiptDir: string, options: { readonly reason: string; readonly requestedBy: string }): Promise<MemoryBlockErasureReceipt[]> {
  const receipts: MemoryBlockErasureReceipt[] = [];
  for (const block of blocks) {
    const receipt = await eraseMemoryBlockWithReceipt(store, block, options);
    if (path.basename(block.id) === block.id) await writeMemoryBlockReceipt(path.join(receiptDir, `${block.id}.json`), receipt);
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
  const storePath = last("--store") ?? DEFAULT_STORE;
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
  const sessionStores = await chatStoresToCheck(last("--session-store")), chats = await checkChatSessionReceipts(receiptDir, names, sessionStores);
  if (chats.size < names.length) try {
    await access(storePath, constants.R_OK);
  } catch {
    return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_STORE", `The store ${shown(path.basename(storePath))} does not exist or cannot be read, so no receipt can be re-checked against it.`, "Pass --store with the store the receipts were written from."), 1);
  }
  let store: FileMemoryStore | undefined;
  const checked: VerifiedReceiptFile[] = [], erasedIds = names.map((name) => name.slice(0, -".json".length)); // a record made from any of them counts as a copy
  for (const file of names) {
    const chat = chats.get(file);
    if (chat !== undefined) { checked.push({ file, ...chat }); continue; }
    const receipt = await readReceiptFile(path.join(receiptDir, file));
    const idOnly = receipt?.recordId !== undefined && receipt.found === false && receipt.contentSha256 === undefined;
    checked.push(receipt === undefined ? { file } : { file, result: await recheckMemoryDeletionReceipt((store ??= openMemoryFile(storePath)), { ...receipt, erasedIds }), ...(idOnly ? { idOnly } : {}) });
  }
  const isVerified = (entry: VerifiedReceiptFile): boolean => (entry.chat ?? entry.result)?.verified === true, failed = checked.filter((entry) => !isVerified(entry));
  const verified = checked.length - failed.length, stores = [...(chats.size < names.length ? [storePath] : []), ...(chats.size > 0 ? sessionStores : [])].map((file) => shown(path.basename(file))).filter((name, index, all) => all.indexOf(name) === index).join(" and ");
  const shownDir = `${shown(receiptDir).replace(/\/+$/u, "")}/`;
  output(io, json, {
    store: storePath, ...(chats.size > 0 ? { sessionStore: sessionStores[0]!, ...(sessionStores.length > 1 ? { sessionStores: [...sessionStores] } : {}) } : {}), receiptDir, verifyReceipts: true, checked: checked.length, verified,
    receipts: checked.map(({ file, result, idOnly, chat }) => (chat !== undefined ? { file, ...chat } : result === undefined ? { file, readable: false, verified: false } : { file, ...result, heldBy: [...result.heldBy], ...(idOnly ? { idOnly } : {}) }))
  }, [
    ...failed.map((entry) => `  ${entry.chat !== undefined ? failedChatReceiptLine(entry.chat, entry.file, entry.unreadStore) : failedReceiptLine(entry)}`),
    `${checked.length} receipt${checked.length === 1 ? "" : "s"} re-checked: ${verified} verified (${shownDir} against ${stores})`,
    ...idOnlyLine(checked), ...chatReceiptLines(checked, sessionStores[1]),
    ...(failed.some((entry) => entry.chat === undefined) ? ["Next: erase each copy named above, write a new receipt with omega memory delete <id> --erase --receipt-out <receipt-dir>/<id>.json, then run omega memory erase --verify-receipts again"] : [])
  ]);
  return verified === checked.length ? 0 : ERASE_EXIT_UNVERIFIED;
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
async function chatStoresToCheck(named: string | undefined): Promise<readonly [string, ...string[]]> {
  return named !== undefined ? [named] : (await import("./chat/chats-place.js")).chatStoresOf(".omega/chat-sessions.json", process.env);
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
  /** The line about a store that stays because a link leads it out of the project (chat/chats-place.ts). */
  readonly left?: string;
}

/** The saved chat sessions `--transcripts` selects, undefined without the flag, or why a store cannot be erased from. */
async function selectTranscripts(switches: ReadonlySet<string>, sessionStore: string | undefined, selection: MemoryEraseSelection): Promise<SelectedTranscripts | string | undefined> {
  if (!switches.has("--transcripts")) return undefined;
  const module = await import("./chat-session-erasure.js");
  const place = sessionStore !== undefined ? { stores: [sessionStore] } : (await import("./chat/chats-place.js")).chatsToErase(module.DEFAULT_CHAT_SESSION_STORE, process.env);
  const stores: SelectedStore[] = [];
  for (const storePath of place.stores) {
    const records = (await module.listChatSessionRecords(storePath)).filter((record) => module.chatSessionEraseSelects(record, selection));
    const matches = await module.chatSessionMatchesWithOutputs(storePath, records);
    if (typeof matches === "string") return matches;
    stores.push({ storePath, records, matches, masked: await maskedSessions(module, storePath, ownField(selection, "ownerId")) });
  }
  return {
    module, stores, storePath: place.stores[0] ?? module.DEFAULT_CHAT_SESSION_STORE,
    records: stores.flatMap((store) => store.records), matches: stores.flatMap((store) => store.matches),
    masked: stores.reduce((sum, store) => sum + store.masked, 0),
    folder: sessionStore !== undefined ? await sessionFolder(sessionStore) : process.cwd(),
    ...("left" in place && place.left !== undefined ? { left: place.left } : {})
  };
}

/** Erases the selected sessions store by store: a receipt is about the store its session was in. */
async function eraseTranscripts(transcripts: SelectedTranscripts, receiptDir: string, options: { readonly reason: string; readonly requestedBy: string }): ReturnType<ChatSessionErasureModule["eraseChatSessions"]> {
  const receipts = [];
  for (const store of transcripts.stores) receipts.push(...await transcripts.module.eraseChatSessions(store.storePath, store.records, receiptDir, options));
  return receipts;
}

function leftLines(transcripts: SelectedTranscripts | undefined): string[] {
  return transcripts?.left === undefined ? [] : [transcripts.left];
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
    ...(transcripts.stores.length > 1 ? { sessionStores: transcripts.stores.map((store) => store.storePath) } : {}), ...(transcripts.left !== undefined ? { sessionsLeft: transcripts.left } : {}),
    sessionsMatched: transcripts.records.length,
    sessions: transcripts.matches.map(({ savedOutputs, ...match }) => ({ ...match, ...(savedOutputs !== undefined ? { savedOutputs: [...savedOutputs] } : {}) })),
    sessionsErased: receipts.filter((receipt) => receipt.erased).length,
    sessionsVerified: receipts.filter((receipt) => receipt.verified).length,
    sessionReceipts: receipts.map((receipt) => ({ ...receipt, heldBy: [...receipt.heldBy] }))
  };
}

export const MEMORY_ERASE_USER_DATA_DOCS = omegaDocsUrl("how-to/memory/erase-a-users-data");

/** The trailing line: what this erase leaves, by what it was asked to erase. */
function notErasedHereLine(blocks: boolean, transcripts: boolean, left: readonly string[]): string {
  const stays = [...(blocks ? [] : ["memory blocks"]), ...(transcripts ? [] : ["chat transcripts"]), ...left];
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
 * ("erase it too"); a copy held by a record derived from the erased record; the operation-log reason; any other cause. No line when
 * every receipt verified.
 */
function unverifiedHints(receipts: ReadonlyArray<Awaited<ReturnType<typeof verifiablyDeleteMemory>>>, recheck: MemoryEraseRecheck): string[] {
  const counts = { reach: 0, parked: 0, derived: 0, log: 0, rest: 0 };
  for (const receipt of receipts) {
    if (receipt.verified) continue;
    if (recheck.unconfirmed.has(receipt.recordId)) counts.parked += 1;
    else if (recheck.heldBy.get(receipt.recordId)?.some((id) => !recheck.parked.has(id)) === true) counts.reach += 1;
    else if (recheck.derived.includes(receipt.recordId) || receipt.auditVerificationReason === DERIVED_COPY_REASON) counts.derived += 1;
    else if (receipt.auditVerificationReason === HELD_TEXT_REASON) counts.log += 1;
    else counts.rest += 1;
  }
  return [
    ...(counts.reach > 0 ? [`${counts.reach} receipt(s) read verified=false: another record outside this request holds the same text; erase it too, then re-check with omega memory delete <id> --erase`] : []),
    ...(counts.parked > 0 ? [`${counts.parked} receipt(s) read verified=false: a parked record outside this request may hold the same text, and its text is not read here; if you do not need that record, erase it too, then re-check with omega memory delete <id> --erase`] : []),
    ...(counts.derived > 0 ? [`${counts.derived} receipt(s) read verified=false: a record derived from the erased record still holds its text; re-check with omega memory delete <id> --erase`] : []),
    ...(counts.log > 0 ? [`${counts.log} receipt(s) read verified=false: an operation-log entry in the erased record's place still names it or holds its text; re-check with omega memory delete <id> --erase`] : []),
    ...(counts.rest > 0 ? [`${counts.rest} receipt(s) read verified=false: each receipt names its cause; re-check with omega memory delete <id> --erase`] : [])
  ];
}

// ---- the user's local trajectories go with the user's saved sessions (chat/trajectory-erasure.ts) ----

type SelectedTrajectories = ReturnType<typeof import("./chat/trajectory-erasure.js")["findUserTrajectories"]>;

/** The user's trajectories, or the file that cannot be read: then nothing is erased, and the refusal names it. */
async function selectTrajectories(userId: string, memoryStorePath: string, skipUnreadable: boolean): Promise<SelectedTrajectories | { readonly unreadable: string; readonly code: string }> {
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

/** The words for trajectories of the erased sessions that are still there: see `countSessionTrajectories`. */
async function sessionTrajectoriesLeft(transcripts: SelectedTranscripts | undefined, memoryStorePath: string): Promise<string[]> {
  if (transcripts === undefined) return [];
  const module = await import("./chat/trajectory-erasure.js"), sessions = await sessionsOf(transcripts);
  try {
    const count = module.countSessionTrajectories(sessions, { memoryStorePath, workspaceRoot: process.cwd(), env: process.env });
    return count === 0 ? [] : [`${trajectoryWords(count)} (records of past turns) of the erased chat sessions`];
  } catch (error) {
    if (error instanceof module.TrajectoryFileError) return [`the records of past turns in ${shown(error.file)}, which cannot be read (${error.code})`];
    throw error;
  }
}

/** The words for the rows an earlier release stored under a masked name (an id that looks like a key, or is very long): they stay. */
function maskedTrajectoryWords(masked: number): string {
  return `${trajectoryWords(masked)} (records of past turns) saved under a masked user name`;
}

function trajectoryWords(count: number): string {
  return `${count} trajector${count === 1 ? "y" : "ies"}`;
}

function trajectoriesBody(trajectories: SelectedTrajectories | undefined, erased: number, masked = trajectories?.masked ?? 0, failed: readonly { readonly file: string; readonly code: string }[] = trajectories?.unread ?? []): JsonObject {
  return trajectories === undefined ? {} : { ...(Math.max(trajectories.rows, erased) > 0 ? { trajectoriesMatched: Math.max(trajectories.rows, erased), trajectoriesErased: erased } : {}), ...(masked > 0 ? { trajectoriesOfMaskedNames: masked } : {}), ...(failed.length > 0 ? { trajectoryFilesFailed: failed.map(({ file, code }) => ({ file, code })) } : {}) };
}
// ---- so do the user's scheduled tasks (chat/scheduled-task-erasure.ts); without --user they stay, and the last line counts them ----
type SelectedScheduledTasks = ReturnType<typeof import("./chat/scheduled-task-erasure.js")["findUserScheduledTasks"]> & { readonly others: number };
async function selectScheduledTasks(userId: string | undefined, memoryStorePath: string): Promise<SelectedScheduledTasks | { readonly unreadable: string; readonly code: string }> {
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
 * named, and the exit status is 3.
 */
async function selectPastTurns(selection: MemoryEraseSelection, transcripts: SelectedTranscripts | undefined, memoryStorePath: string, skipUnreadable: boolean): Promise<SelectedTrajectories | { readonly unreadable: string; readonly code: string } | undefined> {
  const ownerId = ownField(selection, "ownerId");
  if (ownField(selection, "orgId") !== undefined) return undefined;
  const ofUser = ownerId === undefined ? undefined : await selectTrajectories(ownerId, memoryStorePath, skipUnreadable);
  if (ofUser !== undefined && "unreadable" in ofUser) return ofUser;
  const folder = transcripts?.folder;
  const sessions = transcripts === undefined || folder === undefined ? [] : (await sessionsOf(transcripts)).filter(({ userId }) => ownerId === undefined || userId !== ownerId);
  if (folder === undefined || sessions.length === 0) return ofUser;
  const { findFolderTrajectories } = await import("./chat/trajectory-erasure.js");
  const ofSessions = findFolderTrajectories(sessions, folder, { memoryStorePath, workspaceRoot: process.cwd(), env: process.env });
  if (ofUser === undefined) return ofSessions;
  return {
    rows: ofUser.rows + ofSessions.rows, masked: ofUser.masked, unread: [...ofUser.unread ?? [], ...(ofSessions.unread ?? []).filter(({ file }) => !ofUser.unread?.some((known) => known.file === file))],
    erase() {
      const user = ofUser.erase(), rest = ofSessions.erase();
      return { rows: user.rows + rest.rows, masked: user.masked, failed: [...user.failed, ...rest.failed.filter(({ file }) => !user.failed.some((known) => known.file === file))] };
    }
  };
}

/** The project folder whose chats save their sessions in `storePath`, or undefined when the path does not tell it. */
async function sessionFolder(storePath: string): Promise<string | undefined> {
  const file = path.resolve(storePath), { resolveSessionStorePath } = await import("./chat/session-controls.js");
  if (path.basename(path.dirname(file)) === ".omega") return path.dirname(path.dirname(file));
  return resolveSessionStorePath([], process.cwd()) === file ? process.cwd() : undefined;
}

/** The selected sessions, as a trajectory names them. */
async function sessionsOf(transcripts: SelectedTranscripts): Promise<{ readonly sessionId: string; readonly userId: string | undefined }[]> {
  const { CHAT_SESSION_USER_METADATA_KEY } = await import("./chat/chat-user-id.js");
  return transcripts.records.map((record) => {
    const user = ownField(record.metadata ?? {}, CHAT_SESSION_USER_METADATA_KEY);
    return { sessionId: transcripts.module.chatSessionMatch(record).sessionId, userId: typeof user === "string" && user.length > 0 ? user : undefined };
  });
}

/** With `--org-id`, the user's trajectories stay, because they name no organization; the last line counts them. */
async function pastTurnsOfAnyOrg(selection: MemoryEraseSelection, memoryStorePath: string): Promise<string[]> {
  const ownerId = ownField(selection, "ownerId");
  if (ownerId === undefined || ownField(selection, "orgId") === undefined) return [];
  const { findUserTrajectories } = await import("./chat/trajectory-erasure.js");
  const { rows } = findUserTrajectories(ownerId, { memoryStorePath, workspaceRoot: process.cwd(), env: process.env }, { skipUnreadable: true });
  return rows === 0 ? [] : [`${trajectoryWords(rows)} (records of past turns) of this user, which name no organization`];
}

/** The addresses of the TrajectDB servers that may have copies of past turns. Omega cannot erase there. */
async function pastTurnServers(memoryStorePath: string): Promise<string[]> {
  const { trajectoryServers } = await import("./chat/trajectory-erasure.js");
  return trajectoryServers({ memoryStorePath, workspaceRoot: process.cwd(), env: process.env });
}

/** The copies a chat made of a session at the person's request: shared pages and tasks handed over. They name the session, not the user, so the last line counts them. */
async function sessionCopiesLeft(transcripts: SelectedTranscripts | undefined): Promise<string[]> {
  const folder = transcripts === undefined || transcripts.records.length === 0 ? undefined : transcripts.folder;
  if (transcripts === undefined || folder === undefined) return [];
  const [{ chatSharesDir, listChatShares, redactForShare }, { fileSessionHandoffStore, resolveSessionHandoffStorePath }] = await Promise.all([import("./chat/share-surface.js"), import("./chat/session-handoff.js")]);
  const erased = new Set((await sessionsOf(transcripts)).map(({ sessionId }) => sessionId));
  // A saved session holds an id that looks like a key in its masked form; a share and a handed-over task hold it as typed.
  const isErased = (copy: { readonly sessionId: string }): boolean => erased.has(copy.sessionId) || erased.has(redactForShare(copy.sessionId));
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
import type { ChatSessionReceiptCheck } from "./chat-session-receipt.js";
