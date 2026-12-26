import { builtInToolCallName, type ToolApprovalRequest } from "@omega/core";
import { ownField } from "../own-fields.js";
import type { AllowedFamily } from "./yes-kinds.js";
import { placeIn } from "./looking-commands.js";
import { CardFacts } from "./card-facts.js";
import { OutsideFiles } from "./outside-files.js";

/**
 * How often each MCP server was connected or changed a tool while the chat ran. The definition below does not show
 * it: a changed tool keeps its imported one, and the runtime keeps the first tool registered under a name.
 */
const serverChanges = new Map<string, number>();

/** An MCP server was connected, unloaded or changed a tool: what a person allowed for it before no longer counts. */
export function forgetSessionApprovalsOfServer(server: string): void {
  serverChanges.set(server, (serverChanges.get(server) ?? 0) + 1);
}

interface AllowedCall {
  readonly tool: string;
  /** The tool's annotations: each import of a server and each written tool has its own object. */
  readonly definition: unknown;
  readonly changes: number;
  readonly trustedFolder: boolean;
  /** What it stands for, when that is more than this one call: `every call`. */
  readonly covers?: string;
}

function allowedCall(request: ToolApprovalRequest, trustedFolder: boolean): AllowedCall {
  const annotations = ownField(request, "annotations");
  const source =
    annotations === undefined ? undefined : ownField(annotations, "provenance")?.source;
  return {
    tool: String(request.toolName),
    // Omega's own tools do not change while it runs, but a model switch builds them again.
    definition: builtInToolCallName(request) === undefined ? annotations : undefined,
    changes: source === undefined ? 0 : (serverChanges.get(source) ?? 0),
    trustedFolder,
  };
}

/** What holds the commands of the chat at a moment: the person's trust in the folder, and a fence around the shell. */
export interface Standing {
  readonly trustedFolder: boolean;
  readonly fenced: boolean;
}

/** An answer counts while trust and fence are at least as good as when it was given: more trust takes no answer away. */
const stillStands = (given: Standing, now: Standing): boolean =>
  (now.trustedFolder || !given.trustedFolder) && (now.fenced || !given.fenced);

interface Given<T> {
  readonly answer: T;
  readonly standing: Standing;
}

/** What a command line is to the person who allowed it: every word of it, the folder it runs in and the input it gets. */
export function commandAnswerKey(
  tool: string,
  words: readonly string[],
  folder: string,
  input: string | undefined,
): string {
  return [tool, folder, input === undefined ? "" : `input:${input}`, ...words]
    .map((part) => JSON.stringify(part))
    .join(" ");
}

/** A no of the person: how often it was given, and at which of their messages the last time. */
interface SaidNo {
  readonly label: string;
  readonly times: number;
  readonly message: number;
}

/**
 * What a person allowed on the cards of a chat, for the rest of it. An entry stands for one call of a tool, as the tool
 * was defined then and with these arguments; for one command line, word for word; for one script or tool of the project
 * in one folder, however it is started; or for edits, new files and renames in one folder. Kept in memory until the chat
 * ends or a new one starts; the scripts, tools and edits hold again when the person opens the same chat ({@link openKeptAnswers}).
 */
export class SessionToolApprovals {
  #calls = new Map<string, AllowedCall>();
  #commands = new Map<string, Given<string>>();
  #families: Given<AllowedFamily>[] = [];
  #edits = new Map<string, Standing>();
  /** Searches and pages: for the whole chat, or until the message after the one with this number. */
  #pages: { readonly standing: Standing; readonly message?: number }[] = [];
  /** What the person said no to. It is not asked again before their next message, and after a second no not in this chat. */
  #noes = new Map<string, SaidNo>();
  #message = 0;
  /** Calls that stood on the card of another call of the same reply, with what they were then. One yes, one run. */
  #together = new Map<string, string>();
  #facts = new CardFacts();
  #outside = new OutsideFiles();
  /** Other computers, by name: files there that a message names are read without a further question. */
  #computers = new Set<string>();
  /** Command lines a person said yes to once: the second time, the card offers the same line for the whole chat. */
  #seen = new Set<string>();
  /** Tells the file of this chat what holds now, after each change; false when it could not be written. */
  #keep: (() => boolean) | undefined;
  /** The last change is not in that file. */
  #isUnwritten = false;
  /** Scripts that the person said no to after a yes: the yes ends with this window. */
  #notKept = new Set<string>();
  /** Whether helpers may begin without a question. What they want to change or run is not part of it. */
  #helpers = { approved: false };

  /**
   * For the card of this call: the function its "session" answer runs. The answer is for what was true when the card
   * was made, and one that comes after `clear()` is not kept. `key` names the tool and its arguments.
   */
  onCard(key: string, request: ToolApprovalRequest, trustedFolder: boolean, covers?: string): () => void {
    const calls = this.#calls;
    const call = { ...allowedCall(request, trustedFolder), ...(covers === undefined ? {} : { covers }) };
    return () => void calls.set(key, call);
  }

  allows(key: string, request: ToolApprovalRequest, trustedFolder: boolean): boolean {
    const given = this.#calls.get(key);
    if (given === undefined) return false;
    const now = allowedCall(request, trustedFolder);
    return (
      given.definition === now.definition &&
      given.changes === now.changes &&
      given.trustedFolder === now.trustedFolder
    );
  }

  /** The same as `onCard` for a command line. `key` is a {@link commandAnswerKey}, `line` its text for the lists. */
  commandOnCard(key: string, line: string, standing: Standing): () => void {
    const commands = this.#commands;
    return () => void commands.set(key, { answer: line, standing });
  }

  /** Whether exactly this command line was allowed. */
  allowsCommand(key: string, now: Standing): boolean {
    const given = this.#commands.get(key);
    return given !== undefined && stillStands(given.standing, now);
  }

  /** The same for scripts and tools of the project. A new answer for the same script in the same folder replaces the older one. */
  familiesOnCard(families: readonly AllowedFamily[], standing: Standing): () => void {
    const all = this.#families;
    return () => {
      for (const family of families) {
        const before = all.findIndex(({ answer }) => answer.name === family.name && answer.place === family.place && answer.ranIn === family.ranIn);
        if (before >= 0) all.splice(before, 1);
        all.push({ answer: family, standing });
        this.#notKept.delete(family.name);
      }
      if (all === this.#families) this.#changed();
    };
  }

  /** The scripts and tools that are allowed now. */
  families(now: Standing): readonly AllowedFamily[] {
    return this.#families.filter(({ standing }) => stillStands(standing, now)).map(({ answer }) => answer);
  }

  /** The same for edits, new files and renames in the real folder `folder`. */
  editsOnCard(folder: string, standing: Standing): () => void {
    const edits = this.#edits;
    return () => {
      edits.set(folder, standing);
      if (edits === this.#edits) this.#changed();
    };
  }

  /** Whether every one of these real places lies in a folder where edits are allowed. */
  allowsEditsOf(places: readonly string[], now: Standing): boolean {
    const folders = [...this.#edits].filter(([, standing]) => stillStands(standing, now)).map(([folder]) => folder);
    return places.length > 0 && places.every((place) => folders.some((folder) => placeIn(folder, place) !== undefined));
  }

  /** The folders where edits are allowed. */
  get editFolders(): readonly string[] {
    return [...this.#edits.keys()];
  }

  /** The answer about helpers; one that is given after `clear()` to a card from before is not kept. */
  get helpers(): { approved: boolean } {
    return this.#helpers;
  }

  /** The single files outside the open folder that were allowed. */
  get outside(): OutsideFiles {
    return this.#outside;
  }

  /** `/mode default`: every edit asks again. */
  clearEdits(): void {
    this.#edits.clear();
    this.#outside = new OutsideFiles();
    this.#changed();
  }

  /** The person chose no on a card. `keys` say what it was, `label` names it in a sentence. */
  noteNo(keys: readonly string[], label: string): void {
    for (const key of keys) this.#noes.set(key, { label, times: (this.#noes.get(key)?.times ?? 0) + 1, message: this.#message });
    for (const { answer } of this.#families) if (label.includes(answer.name)) this.#notKept.add(answer.name);
    this.#changed();
  }

  /** What the person said no to, when one of `keys` may not be asked about now. */
  saidNo(keys: readonly string[]): string | undefined {
    return keys
      .map((key) => this.#noes.get(key))
      .find((no) => no !== undefined && (no.message === this.#message || no.times > 1))?.label;
  }

  /** The person allowed it after all. */
  forgetNo(keys: readonly string[]): void {
    for (const key of keys) this.#noes.delete(key);
  }

  /** The person sent a message: Omega may ask once more, and about something they name now as if for the first time. */
  nextMessage(text: string): void {
    this.#message += 1;
    this.#together.clear();
    this.#outside.nextMessage();
    this.#facts.noteTurn();
    this.#facts.noteTyped(text);
    for (const [key, { label }] of this.#noes) if (text.includes(label)) this.#noes.delete(key);
  }

  /** What the person said no to, for the lists. */
  get noes(): readonly string[] {
    return [...new Set([...this.#noes.values()].map(({ label }) => label))];
  }

  /** For the card of a search or a page: `forChat` keeps the answer for the chat, else it holds for the question that runs. */
  pagesOnCard(standing: Standing, forChat: boolean): () => void {
    const pages = this.#pages;
    const message = this.#message;
    return () => void pages.push({ standing, ...(forChat ? {} : { message }) });
  }

  /** Whether searches and pages are allowed now. */
  allowsPages(now: Standing): boolean {
    return this.#pages.some(({ standing, message }) => stillStands(standing, now) && (message === undefined || message === this.#message));
  }

  /**
   * The same for an address that Omega made up: only the answer for the chat covers it, and only before anything of the
   * person's was read. After that a page could get Omega to send some of it away in such an address.
   */
  allowsMadeUpPages(now: Standing): boolean {
    return !this.#facts.hasRead && this.#pages.some(({ standing, message }) => message === undefined && stillStands(standing, now));
  }

  /** Searches and pages are allowed for the whole chat. */
  get pagesForChat(): boolean {
    return this.#pages.some(({ message }) => message === undefined);
  }

  /** What the cards have to know of the chat so far. */
  get facts(): CardFacts {
    return this.#facts;
  }

  /** The person said yes to a card that also named the call `callId`, exactly as `key` describes it. */
  allowTogether(callId: string, key: string): void {
    this.#together.set(callId, key);
  }

  /** Whether this call stood on such a card; the yes is used up here. */
  takeTogether(callId: string, key: string): boolean {
    const given = this.#together.get(callId);
    this.#together.delete(callId);
    return given === key;
  }

  /** Notes that the person allowed this line once; true when it was noted before. */
  seen(key: string): boolean {
    return this.#seen.has(key);
  }

  noteSeen(key: string): void {
    this.#seen.add(key);
  }

  /** The allowed command lines and scripts, as the lists name them. */
  get commands(): readonly string[] {
    return [...this.#families.map(({ answer }) => answer.name), ...[...this.#commands.values()].map(({ answer }) => answer)];
  }

  /** The person takes back what they allowed for a command: the scripts and the lines these two find. Names them. */
  endCommands(isScript: (name: string) => boolean, isLine: (line: string) => boolean): readonly string[] {
    const ended = new Set<string>();
    // In place: the card that is open now keeps its answer in these lists.
    for (let at = this.#families.length - 1; at >= 0; at -= 1) {
      const { name } = this.#families[at]!.answer;
      if (!isScript(name)) continue;
      this.#families.splice(at, 1);
      ended.add(name);
    }
    for (const [key, { answer }] of this.#commands) if (isLine(answer) && this.#commands.delete(key)) ended.add(answer);
    if (ended.size > 0) this.#changed();
    return [...ended];
  }

  /** The same for a tool, by its name or by the key of one call of it. */
  endCalls(named: string): void {
    for (const [key, { tool }] of this.#calls) if (tool === named || key === named) this.#calls.delete(key);
  }

  /** Searches and pages ask again. */
  endPages(): void {
    this.#pages.length = 0;
  }

  /** Helpers ask again. In place: a card that is open now keeps its answer here. */
  endHelpers(): void {
    this.#helpers.approved = false;
  }

  /** Everything allowed for this chat in words, for `/permissions`. */
  get allowed(): readonly string[] {
    return [
      ...this.#families.map(({ answer }) => `"${answer.name}" with plain options, in ${answer.place}`),
      ...[...this.#commands.values()].map(({ answer }) => `exactly: ${answer}`),
      ...this.editFolders.map((folder) => `edits, new files and renames in ${folder}`),
      ...this.#outside.files.map((file) => `changes to the one file ${file}`),
      ...this.computers.map((name) => `reading files on ${name} that you name`),
      ...(this.pagesForChat ? ["searches and public pages"] : []),
      ...(this.#helpers.approved ? ["helpers that work on a task"] : []),
      ...new Set([...this.#calls.values()].map(({ tool, covers }) => `${tool} (${covers ?? "this exact tool call"})`)),
    ];
  }

  /** Files on this other computer that a message names are read without a further question. */
  allowComputer(name: string): void {
    this.#computers.add(name.toLowerCase());
  }

  allowsComputer(name: string): boolean {
    return this.#computers.has(name.toLowerCase());
  }

  /** The person takes that back, by the name of the computer or by its row in the list. */
  forgetComputer(named: string): void {
    const row = /^(?:reading files on )?[\\/]*([^\\/\s]+)(?: that you name)?$/iu.exec(named)?.[1];
    if (row !== undefined) this.#computers.delete(row.toLowerCase());
  }

  get computers(): readonly string[] {
    return [...this.#computers];
  }

  /** The tool of each allowed call. */
  get tools(): readonly string[] {
    return [...this.#calls.values()].map(({ tool }) => tool);
  }

  clear(): void {
    this.#calls = new Map();
    this.#commands = new Map();
    this.#families = [];
    this.#edits = new Map();
    this.#noes = new Map();
    this.#together = new Map();
    this.#pages = [];
    this.#facts = new CardFacts();
    this.#outside = new OutsideFiles();
    this.#computers = new Set();
    this.#seen = new Set();
    this.#notKept = new Set();
    this.#helpers = { approved: false };
    this.#changed();
  }

  #changed(): void {
    this.#isUnwritten = this.#keep?.() === false;
  }

  /** The last thing the person changed here could not be written into the file of this chat. */
  get isUnwritten(): boolean {
    return this.#isUnwritten;
  }

  keepIn(keep: (() => boolean) | undefined): void {
    this.#keep = keep;
    this.#isUnwritten = false;
  }

  /** What the file of this chat takes along: only what can be compared with the project when the chat is opened again. */
  get kept(): KeptAnswers {
    return {
      families: this.#families.flatMap(({ answer, standing }) => {
        const project = this.#notKept.has(answer.name) ? undefined : keptFor(answer, standing);
        return project === undefined ? [] : [{ answer, standing, project }];
      }),
      edits: [...this.#edits].map(([answer, standing]) => ({ answer, standing })),
    };
  }

  /** The chat was opened again: these hold as they did. */
  take({ families, edits }: KeptAnswers): void {
    for (const { answer, standing } of families) this.#families.push({ answer, standing });
    for (const { answer, standing } of edits) this.#edits.set(answer, standing);
  }

  /** Another chat comes into this window: nothing of this one holds in it, and its file stays as it is. */
  leave(): void {
    this.keepIn(undefined);
    this.clear();
  }

  copy(): SessionToolApprovals {
    const copy = new SessionToolApprovals();
    copy.#calls = new Map(this.#calls);
    copy.#helpers = { ...this.#helpers };
    copy.#commands = new Map(this.#commands);
    copy.#families = [...this.#families];
    copy.#edits = new Map(this.#edits);
    copy.#noes = new Map(this.#noes);
    copy.#facts = this.#facts;
    copy.#outside = this.#outside.copy();
    copy.#computers = new Set(this.#computers);
    copy.#pages = [...this.#pages];
    copy.#message = this.#message;
    copy.#seen = new Set(this.#seen);
    return copy;
  }
}

/** What of these answers goes with the chat when it is opened again: scripts and tools of the project, and edits in a folder. */
export interface KeptAnswers {
  /** With what must be the same in the project ({@link keptFor}). */
  readonly families: readonly (Given<AllowedFamily> & { readonly project: string })[];
  readonly edits: readonly Given<string>[];
}

/** The number says what such an answer means: a release that means something else by it takes another one, and drops the file. */
const KEPT_ANSWERS = "omega-chat-answers/1";
const LONGEST_UNUSED_MS = 30 * 24 * 60 * 60 * 1000;
const LARGEST_FILE = 200_000;

/** The chat whose answers are kept, where a person sits in front of it. */
export interface ChatOfAnswers {
  /** The store that has the chat's file. One that keeps no files keeps no answers either. */
  readonly store: object;
  readonly recordId: string;
  readonly workspaceRoot: string;
  readonly env: NodeJS.ProcessEnv;
  /** The level of now. While only plans are made nothing is taken along. */
  readonly mode: string;
}

/** What binds a file of answers to one chat in one folder of this computer. */
interface Bond {
  readonly protocol: string;
  readonly folder: string;
  /** The device and the number of the folder: one that was made anew at the same place is another one. */
  readonly place: string;
  readonly record: string;
  /** The sum of the chat's own file, as this program wrote it last. */
  readonly chat: string;
}

function placeOf(folder: string): string {
  const { dev, ino } = statSync(folder, { bigint: true });
  return `${dev}:${ino}`;
}

const folderOfAnswers = (env: NodeJS.ProcessEnv): string => path.join(connectHomeDir(env), "chat-answers");

/** A file of answers has the name of the chat's own file, as a sum: whoever deletes that one finds it. */
function nameOfAnswers(chatFile: string): string {
  const real = path.join(resolveDirectoryKey(path.dirname(chatFile)), path.basename(chatFile));
  return createHash("sha256").update(real).digest("hex").slice(0, 40);
}

function filesIn(folder: string): readonly string[] {
  try {
    return readdirSync(folder).filter((file) => regExpExec(/^[0-9a-f]{40}\.(?:json|\d+\.open(?:\.new)?)$/u, file) !== null);
  } catch {
    return [];
  }
}

/** The chat of `chatFile` is deleted: what was allowed in it goes with it, also when a window has it. Throws when a file stays. */
export function removeKeptAnswers(chatFile: string | undefined, env: NodeJS.ProcessEnv): void {
  if (chatFile === undefined) return;
  const folder = folderOfAnswers(env);
  const own = `${nameOfAnswers(chatFile)}.`;
  for (const file of filesIn(folder)) if (file.startsWith(own)) rmSync(path.join(folder, file), { force: true });
}

/** Chats that nobody opens any more: their answers hold no longer, so their files go. */
function removeUnused(folder: string): void {
  for (const file of filesIn(folder))
    try {
      const place = path.join(folder, file);
      const pid = Number(regExpExec(/\.(\d+)\.open/u, file)?.[1]);
      const isOld = Date.now() - lstatSync(place).mtimeMs > LONGEST_UNUSED_MS;
      if (isOld && (Number.isNaN(pid) || !processIsAlive(pid))) rmSync(place, { force: true });
    } catch {
      // Another window was faster, or it stays for the next time.
    }
}

/** The answers of one open chat: a file in Omega's own home folder, which only one window has at a time. */
class AnswersFile {
  readonly #name: string;
  readonly #open: string;
  /** The file is there. One that is gone without us was taken back in another window. */
  #isThere = false;
  /** The file waits for the next window, and it was made for this sum of the chat. */
  #waitsFor: string | undefined;
  readonly #release = (): void => this.close();

  constructor(
    readonly answers: SessionToolApprovals,
    readonly chat: ChatOfAnswers,
    readonly state: ChatFileState,
  ) {
    this.#name = path.join(folderOfAnswers(chat.env), nameOfAnswers(state.file));
    this.#open = `${this.#name}.${process.pid}.open`;
  }

  #names(): { readonly folder: string; readonly files: readonly string[] } {
    const folder = path.dirname(this.#name);
    const own = `${path.basename(this.#name)}.`;
    return { folder, files: filesIn(folder).filter((file) => file.startsWith(own) && !file.endsWith(".new")) };
  }

  /** The windows that have this chat's answers now, by the names of their files. */
  otherWindows(): readonly string[] {
    const { folder, files } = this.#names();
    return files.flatMap((file) => {
      const pid = Number(regExpExec(/\.(\d+)\.open$/u, file)?.[1]);
      return pid !== process.pid && processIsAlive(pid) ? [path.join(folder, file)] : [];
    });
  }

  /** Takes the file, so that no second window can, and gives what holds. False when another window has it. */
  take(): KeptAnswers | false | undefined {
    if (this.otherWindows().length > 0) return false;
    const { folder, files } = this.#names();
    for (const file of [...files].sort()) {
      try {
        // Renaming is one step: of two windows only one gets the file. A window that was killed leaves its own behind.
        renameSync(path.join(folder, file), this.#open);
        this.#isThere = true;
      } catch {
        // Another window was faster.
      }
    }
    if (!this.#isThere) return undefined;
    const kept = this.#read(this.state.written);
    if (kept === undefined) this.#remove();
    return kept;
  }

  #read(chat: string | undefined): KeptAnswers | undefined {
    try {
      const stat = lstatSync(this.#open);
      const { size, mtimeMs } = stat;
      if (!stat.isFile() || size > LARGEST_FILE || Date.now() - mtimeMs > LONGEST_UNUSED_MS) return undefined;
      const { mac, body } = JSON.parse(readFileSync(this.#open, "utf8")) as Record<string, unknown>;
      if (typeof mac !== "string" || typeof body !== "string") return undefined;
      const right = Buffer.from(this.#mac(body) ?? "", "hex");
      const given = Buffer.from(mac, "hex");
      if (right.length !== 32 || given.length !== 32 || !timingSafeEqual(right, given)) return undefined;
      const { bond, families, edits } = JSON.parse(body) as { readonly bond: Bond } & KeptAnswers;
      const now = this.#bond(chat);
      if (now === undefined || JSON.stringify(bond) !== JSON.stringify(now)) return undefined;
      return { families, edits };
    } catch {
      return undefined;
    }
  }

  #bond(chat: string | undefined): Bond | undefined {
    const { workspaceRoot, recordId } = this.chat;
    if (chat === undefined) return undefined;
    const folder = resolveDirectoryKey(workspaceRoot);
    return { protocol: KEPT_ANSWERS, folder, place: placeOf(folder), record: recordId, chat };
  }

  #mac(body: string, missing?: "make"): string | undefined {
    const key = approvalKey(this.chat.env, missing);
    return key === undefined ? undefined : createHmac("sha256", key).update(`${KEPT_ANSWERS}\n${body}`).digest("hex");
  }

  /** Touches nothing where there is no file: most chats never have one, and some are not in this home at all. */
  #remove(): void {
    if (!this.#isThere) return;
    rmSync(this.#open, { force: true });
    this.#isThere = false;
  }

  /** Writes what holds now. False when it could not be written: then what stood there before can hold again. */
  write(): boolean {
    try {
      if (this.#isThere && !existsSync(this.#open)) {
        this.answers.keepIn(undefined);
        return true;
      }
      // What waited was not taken along: from the first answer here on, only the answers of this window count.
      if (this.#waitsFor !== undefined) rmSync(`${this.#name}.json`, { force: true });
      this.#waitsFor = undefined;
      this.state.isOpen = true;
      this.#put(this.answers.kept);
      return true;
    } catch {
      return false;
    }
  }

  #put({ families, edits }: KeptAnswers): void {
    const bond = this.#bond(this.state.written);
    if (families.length + edits.length === 0 || bond === undefined) {
      this.#remove(); // also while the chat has no file yet: these are written with its first turn
      return;
    }
    const body = JSON.stringify({ bond, families, edits });
    const mac = this.#mac(body, "make")!;
    ensurePrivateOmegaDir(path.dirname(this.#open));
    const next = `${this.#open}.new`;
    writeFileSync(next, JSON.stringify({ mac, body }), { mode: 0o600 });
    renameSync(next, this.#open);
    if (!this.#isThere) process.once("exit", this.#release);
    this.#isThere = true;
  }

  /** The next window may have the file. What this one still writes into the chat does not end it. */
  putBack(): void {
    process.removeListener("exit", this.#release);
    this.state.isOpen = false;
    if (!this.#isThere) return;
    this.#isThere = false;
    try {
      renameSync(this.#open, `${this.#name}.json`);
      this.#waitsFor = this.state.written;
    } catch {
      // It was taken back in another window.
    }
  }

  /** This window wrote the file of the chat: the answers go along with it. */
  chatWasWritten(): void {
    const before = this.#waitsFor;
    if (before === undefined) return void (this.state.isOpen === true && this.write());
    this.#waitsFor = undefined;
    if (this.state.read !== before) return; // something else had changed the chat: the answers end
    try {
      renameSync(`${this.#name}.json`, this.#open);
      this.#isThere = true;
      const kept = this.#read(before);
      if (kept === undefined) this.#remove();
      else this.#put(kept);
      this.putBack();
    } catch {
      // Another window has it, or it was taken back.
    }
  }

  /** The chat is left, with the project as it is now. */
  close(): void {
    if (this.#isThere) this.write();
    this.putBack();
  }
}

const openFiles = new WeakMap<SessionToolApprovals, AnswersFile>();

/**
 * A person opened a chat: what they allowed in it for the chat holds again, when it is the same chat in the same folder. Gives
 * the row that says so. Only for a chat with a person in front of it; nothing is asked where nobody can answer.
 */
export function openKeptAnswers(answers: SessionToolApprovals, chat: ChatOfAnswers): string | undefined {
  leaveKeptAnswers(answers);
  openFiles.delete(answers);
  const state = chatFileOf(chat.store, chat.recordId);
  if (state === undefined) return undefined;
  const file = new AnswersFile(answers, chat, state);
  openFiles.set(answers, file);
  removeUnused(folderOfAnswers(chat.env));
  state.written = state.opened ?? state.written;
  state.opened = undefined;
  state.whenWritten = undefined;
  const kept = file.take();
  if (kept === false) return undefined; // another window has it, and keeps it
  if (chat.mode === "plan") {
    file.putBack(); // while only plans are made nothing is taken along
  } else if (kept !== undefined) {
    const managed = loadManagedSettings(chat.env);
    const isTrusted = directoryTrustAllowsRelaxations(chat);
    const stands = ({ standing }: Given<unknown>): boolean => isTrusted || !standing.trustedFolder;
    const mayEdit = managed.errors.length === 0 && checkManagedModePolicy(managed.settings, "auto-edit").allowed;
    const isSame = ({ answer, standing, project }: KeptAnswers["families"][number]): boolean => keptFor(answer, standing) === project;
    answers.take({
      families: managed.errors.length === 0 ? kept.families.filter((one) => stands(one) && isSame(one)) : [],
      edits: mayEdit ? kept.edits.filter(stands) : [],
    });
    file.write();
  }
  answers.keepIn(() => file.write());
  state.whenWritten = () => file.chatWasWritten();
  if (chat.mode !== "plan") state.isOpen = true;
  const { families, edits } = answers.kept;
  const names = [
    ...families.map(({ answer }) => printableName(answer.name)),
    ...edits.map(({ answer }) => `changes to files in ${printableName(path.basename(answer))}`),
  ];
  if (names.length === 0) return undefined;
  const shown = names.length > 4 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(", ");
  return `Still allowed in this chat: ${shown}. /approve clear takes it back.`;
}

/** The chat that is open is left: nothing of it holds here any more, and its file waits for the next time. */
export function leaveKeptAnswers(answers: SessionToolApprovals): void {
  openFiles.get(answers)?.close();
  answers.leave();
}

/** The chat is deleted: nothing of it holds here any more, and what was written for it goes. */
export function endKeptAnswers(answers: SessionToolApprovals): void {
  answers.leave();
  openFiles.get(answers)?.close();
}

/** Another chat is open in the window. Only a window whose answers were opened for a person takes some along. */
export function reopenKeptAnswers(answers: SessionToolApprovals, chat: ChatOfAnswers): string | undefined {
  if (openFiles.has(answers)) return openKeptAnswers(answers, chat);
  answers.leave();
  return undefined;
}

export function chatFileOf(store: object, id: string): ChatFileState | undefined {
  const { chatFile } = store as { readonly chatFile?: (id: string) => ChatFileState };
  return typeof chatFile === "function" ? chatFile.call(store, id) : undefined;
}

export const STAYS_IN_FILE =
  "It could not be taken out of Omega's own folder: when you open this chat again, it can hold again.";

/** After a person took everything back: no file of this chat stays, whichever window wrote it. One sentence for them, or none. */
export function afterClearing(answers: SessionToolApprovals): string | undefined {
  const file = openFiles.get(answers);
  if (file === undefined) return undefined;
  try {
    const others = file.otherWindows().length;
    removeKeptAnswers(file.state.file, file.chat.env);
    return others === 0 ? undefined : "This chat is open in another window too: there it still holds until that window is closed.";
  } catch {
    return STAYS_IN_FILE;
  }
}
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";
import { regExpExec } from "../own-fields.js";
import { approvalKey } from "./approval-rules.js";
import { directoryTrustAllowsRelaxations, resolveDirectoryKey } from "./directory-trust.js";
import { keptFor } from "./kept-families.js";
import { processIsAlive } from "./live-sessions.js";
import { checkManagedModePolicy, loadManagedSettings } from "./managed-settings.js";
import { ensurePrivateOmegaDir } from "./omega-dir.js";
import { printableName } from "../consent-text.js";
import type { ChatFileState } from "./session-store-v2.js";
