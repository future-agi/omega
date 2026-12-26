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
 * in one folder, however it is started; or for edits, new files and renames in one folder. Kept in memory only, until
 * the chat ends or a new one starts.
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

  /**
   * For the card of this call: the function its "session" answer runs. The answer is for what was true when the card
   * was made, and one that comes after `clear()` is not kept. `key` names the tool and its arguments.
   */
  onCard(key: string, request: ToolApprovalRequest, trustedFolder: boolean): () => void {
    const calls = this.#calls;
    const call = allowedCall(request, trustedFolder);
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
      }
    };
  }

  /** The scripts and tools that are allowed now. */
  families(now: Standing): readonly AllowedFamily[] {
    return this.#families.filter(({ standing }) => stillStands(standing, now)).map(({ answer }) => answer);
  }

  /** The same for edits, new files and renames in the real folder `folder`. */
  editsOnCard(folder: string, standing: Standing): () => void {
    const edits = this.#edits;
    return () => void edits.set(folder, standing);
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

  /** The single files outside the open folder that were allowed. */
  get outside(): OutsideFiles {
    return this.#outside;
  }

  /** `/mode default`: every edit asks again. */
  clearEdits(): void {
    this.#edits.clear();
    this.#outside = new OutsideFiles();
  }

  /** The person chose no on a card. `keys` say what it was, `label` names it in a sentence. */
  noteNo(keys: readonly string[], label: string): void {
    for (const key of keys) this.#noes.set(key, { label, times: (this.#noes.get(key)?.times ?? 0) + 1, message: this.#message });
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

  /** Everything allowed for this chat in words, for `/permissions`. */
  get allowed(): readonly string[] {
    return [
      ...this.#families.map(({ answer }) => `"${answer.name}" with plain options, in ${answer.place}`),
      ...[...this.#commands.values()].map(({ answer }) => `exactly: ${answer}`),
      ...this.editFolders.map((folder) => `edits, new files and renames in ${folder}`),
      ...this.#outside.files.map((file) => `changes to the one file ${file}`),
      ...this.computers.map((name) => `reading files on ${name} that you name`),
      ...(this.pagesForChat ? ["searches and public pages"] : []),
      ...this.tools.map((tool) => `${tool} (this exact tool call)`),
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
  }

  copy(): SessionToolApprovals {
    const copy = new SessionToolApprovals();
    copy.#calls = new Map(this.#calls);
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
