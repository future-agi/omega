/**
 * Where each chat ran, by its past turns. Each turn is written with its place; about those of earlier versions, which have none, the
 * home says what it can (earlier-chats.ts), and what happened since makes that stricter: an old turn on a model that ran on this
 * computer later can have run here too, and beside an own server no old turn counts.
 */
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { ownField } from "../own-fields.js";
import { AT_A_PROVIDER, ON_THIS_COMPUTER } from "./places-of-words.js";

/** Vendors in front of a model, as in `openai:gpt-4o-mini`. Only those whose name no model has that runs on an own computer. */
const VENDOR_IN_FRONT = /^(?:openai|anthropic|google|gemini|vertex|bedrock|azure|openrouter):/iu;
/** What models are called that only their makers run: how the name begins, and the words that may follow beside numbers. */
const MAKERS_MODEL = /^(?:claude|chatgpt|codex|gemini-\d[\d.]*|gpt-\d[\d.]*o?|o[1-9])(?=[-@]|$)/iu;
const MAKERS_WORDS =
  /^(?:\d[\d.]*o?|opus|sonnet|haiku|fable|instant|pro|flash|lite|mini|nano|turbo|max|codex|chat|luna|sol|astra|latest|preview|exp|thinking|search|deep|research)$/iu;

/** Whether an earlier turn's model says that a provider ran it. An open model, or one named after a maker's, can have run anywhere. */
export function saysProvider(model: string): boolean {
  if (VENDOR_IN_FRONT.test(model)) return true;
  const name = model.slice(model.lastIndexOf("/") + 1);
  const begin = MAKERS_MODEL.exec(name)?.[0];
  if (begin === undefined) return false;
  const rest = name.slice(begin.length).split(/[-@]/u).slice(1);
  return (
    (begin.toLowerCase() !== "claude" || rest.length > 0) &&
    rest.every((word) => MAKERS_WORDS.test(word))
  );
}

/** A past turn, as far as it tells where it ran. */
export interface TurnWithPlace {
  readonly model: string;
  readonly timestamp?: string;
  readonly sessionId?: string;
  readonly ranAt?: string;
}

/** What a home says about its past turns from before each had its place (earlier-chats.ts). */
export interface EarlierChats {
  /** When it was looked at: a turn without a place that is later comes from an older version, and nobody looked at that. */
  readonly before: number;
  /** They ran at providers; or only the names of some models say so; or not even these. */
  readonly say: "providers" | "names" | "nothing";
  /** Whether a chat of then ran in this folder, or the person trusted it then: a copied one brings the words of another computer. */
  readonly knowsFolder?: () => boolean;
}

/**
 * Where a past turn ran. One of an earlier version does not say it, and neither does its saved chat: it has the name of its model
 * only, and a price that was made of that name. Undefined when nobody else than the person can tell.
 */
export function placeOfTurn(turn: TurnWithPlace, earlier?: EarlierChats): string | undefined {
  const place = ownField(turn, "ranAt");
  const model = turn.model.trim();
  if (place !== undefined) return place;
  if (model.toLowerCase() === "echo") return ON_THIS_COMPUTER; // the demo
  const isEarlier = Date.parse(ownField(turn, "timestamp") ?? "") < (earlier?.before ?? 0);
  if (isEarlier && earlier?.say === "providers") return AT_A_PROVIDER;
  return earlier?.say !== "nothing" && saysProvider(model) ? AT_A_PROVIDER : undefined;
}

/** Ollama's own cloud: no server of the person's, and its models have fixed names. */
const OLLAMA_CLOUD = "own:ollama.com";

interface Chat {
  /** Where its turns say that they ran. */
  readonly places: Set<string>;
  /** The models of its turns that say no place, and whether each was before the home was looked at. */
  readonly unplaced: Map<string, { readonly model: string; readonly timestamp: string }>;
  /** Its latest turn. */
  latest: TurnWithPlace;
}

/** What has been read of the file: only lines are added to it, so the next time begins where this one ended. */
interface Read {
  readonly file: string;
  readonly inode: number;
  /** The end of the last whole line, in bytes. */
  end: number;
  readonly chats: Map<string, Chat>;
  /** The models that ran on this computer or on an own server since the place is written down. */
  readonly ownModels: Set<string>;
  ownServer: boolean;
}

export interface PlacesOfChats {
  /** What the home says about turns without a place, with what is known since. */
  readonly home: () => EarlierChats | undefined;
  readonly knows: (sessionId: string) => boolean;
  /**
   * Undefined when a turn of the chat cannot be placed, or when it ran in several places. Also for a chat that the past turns do not
   * know: it came with its folder from another computer, or ended before its first turn did.
   */
  readonly placeOf: (sessionId: string) => string | undefined;
  /** Where its latest turn ran: all that stands in the chat went there with it. */
  readonly latestPlaceOf: (sessionId: string) => string | undefined;
  readonly placeOfOne: (turn: TurnWithPlace) => string | undefined;
  readonly all: () => readonly (string | undefined)[];
}

const MOST_AT_ONCE = 16 * 1024 * 1024;

export function placesOfChats(
  pastTurnsFile: () => string | undefined,
  earlier: () => EarlierChats | undefined,
): PlacesOfChats {
  let read: Read | undefined;
  /** The file as far as it is written now. */
  const now = (): Read | undefined => {
    const file = pastTurnsFile();
    if (file === undefined) return undefined;
    try {
      const { ino, size } = statSync(file);
      if (read?.file !== file || read.inode !== ino || size < read.end)
        read = {
          file,
          inode: ino,
          end: 0,
          chats: new Map(),
          ownModels: new Set(),
          ownServer: false,
        };
      if (size > read.end) readOn(read, size);
      return read;
    } catch {
      return undefined; // not written yet
    }
  };
  const home = (): EarlierChats | undefined => {
    const said = earlier();
    return said !== undefined && now()?.ownServer === true ? { ...said, say: "nothing" } : said;
  };
  const placeOfOne: PlacesOfChats["placeOfOne"] = (turn) => {
    const isOwn = now()?.ownModels.has(turn.model.trim().toLowerCase()) === true;
    return ownField(turn, "ranAt") ?? (isOwn ? undefined : placeOfTurn(turn, home()));
  };
  const placeOfKnown = ({ places, unplaced }: Chat): string | undefined => {
    const all = new Set([...places, ...[...unplaced.values()].map(placeOfOne)]);
    return all.size === 1 ? [...all][0] : undefined;
  };
  return {
    home,
    placeOfOne,
    knows: (sessionId) => now()?.chats.has(sessionId) === true,
    placeOf: (sessionId) => {
      const chat = now()?.chats.get(sessionId);
      return chat === undefined ? undefined : placeOfKnown(chat);
    },
    latestPlaceOf: (sessionId) => {
      const chat = now()?.chats.get(sessionId);
      return chat === undefined ? undefined : placeOfOne(chat.latest);
    },
    all: () => [...(now()?.chats.values() ?? [])].map(placeOfKnown),
  };
}

/** Reads the whole lines between the last end and `size`. */
function readOn(read: Read, size: number): void {
  const open = openSync(read.file, "r");
  let most = MOST_AT_ONCE;
  try {
    while (read.end < size) {
      const bytes = Buffer.alloc(Math.min(size - read.end, most));
      const count = readSync(open, bytes, 0, bytes.length, read.end);
      if (count <= 0) return;
      const end = bytes.lastIndexOf(0x0a, count - 1) + 1;
      if (end === 0 && count === size - read.end) return; // the rest of a line that is being written
      if (end === 0) most *= 2; // a line longer than that
      for (const line of bytes.toString("utf8", 0, end).split("\n")) take(read, line);
      read.end += end;
    }
  } finally {
    closeSync(open);
  }
}

function take(read: Read, line: string): void {
  let turn: unknown;
  try {
    turn = JSON.parse(line);
  } catch {
    return; // empty or damaged
  }
  if (turn === null || typeof turn !== "object") return;
  const field = (name: string): string => {
    const value: unknown = ownField(turn, name);
    return typeof value === "string" ? value : "";
  };
  const [sessionId, model, ranAt, timestamp] = ["sessionId", "model", "ranAt", "timestamp"].map(
    field,
  );
  if (ranAt !== undefined && ranAt !== "" && ranAt !== AT_A_PROVIDER) {
    read.ownModels.add((model ?? "").trim().toLowerCase());
    if (ranAt.startsWith("own:") && ranAt !== OLLAMA_CLOUD) read.ownServer = true;
  }
  if (sessionId === undefined || sessionId === "") return;
  const isPlaced = ranAt !== undefined && ranAt !== "";
  const one = { model: model ?? "", timestamp: timestamp ?? "" };
  const latest = isPlaced ? { ...one, ranAt } : one;
  const chat = read.chats.get(sessionId) ?? { places: new Set(), unplaced: new Map(), latest };
  read.chats.set(sessionId, chat);
  chat.latest = latest;
  if (isPlaced) chat.places.add(ranAt);
  else {
    // The latest turn on a model stands for the others: when that one is old enough, all are.
    const kept = chat.unplaced.get(one.model);
    if (kept === undefined || kept.timestamp < one.timestamp) chat.unplaced.set(one.model, one);
  }
}
