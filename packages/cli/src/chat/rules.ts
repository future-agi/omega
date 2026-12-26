/**
 * Rules: how a person wants Omega to work, in their own words. A fact goes along with a message that it has to do with. A rule goes along
 * with every message, in every chat or in every chat of one project, because no message looks like it.
 *
 * All rules lie in one memory file in the Omega home, of the same kind and with the same encryption as the memory of a project, and never in a
 * project: nothing that a clone or a pull brings can be a rule. Who said the words is asked where a rule is made (memory-tools.ts).
 */
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { checkMemoryDurability, FileMemoryStore, type MemoryRecord } from "@omega/core";
import { ownField } from "../own-fields.js";
import { resolveDirectoryKey, resolveGitRoot } from "./directory-trust.js";
import { profileHome } from "./profiles.js";
import { holdPlaces, placesNamed } from "./rule-places.js";
import { ASKED_ABOUT_THERE, RULES_HEADER } from "./rules-text.js";
import { holdsUnseen } from "./typed-rule.js";

export const RULE_TAG = "rule";
const EVERY_CHAT = "every-chat";
/** More rules than this, or longer ones, would crowd out the message itself. */
export const MOST_RULES = 20;
const MOST_TOKENS = 1_500;
export const LONGEST_RULE = 500;

export interface Rule {
  readonly id: string;
  /** A small number that stays the same as long as the rule is there; the model and the person mean the rule by it. */
  readonly name: string;
  /** What the person said, on one line. */
  readonly words: string;
  /** The project it is for; absent: every chat. */
  readonly project?: string;
  /** The folders and files that it says not to change (rule-places.ts). */
  readonly places?: readonly string[];
}

/** Whose rules, and where the chat runs. */
export interface RulePlace {
  readonly env: NodeJS.ProcessEnv;
  readonly workspaceRoot: string;
  /** The chat's `--user`. */
  readonly whose?: string | undefined;
}

export type SavedRule =
  | {
      readonly kind: "saved";
      readonly rule: Rule;
      readonly isNew: boolean;
      readonly replaced: readonly Rule[];
    }
  /** There are as many as go along: one has to go first. */
  | { readonly kind: "full"; readonly rules: readonly Rule[] }
  | {
      readonly kind: "not-saved";
      readonly reason: "empty" | "too-long" | "unseen" | "holds-key" | "not-kept";
    };

export function rulesFolder(env: NodeJS.ProcessEnv): string {
  return path.join(profileHome(env), "rules");
}
function rulesFile(env: NodeJS.ProcessEnv): string {
  return path.join(rulesFolder(env), "rules.json");
}

function openRules(env: NodeJS.ProcessEnv): FileMemoryStore {
  return new FileMemoryStore(rulesFile(env), {
    // The person's own words: an order is what they are here. Only a key or a password is refused.
    writeGate: {
      blockOn: { secrets: true, poison: false, contradictions: false, detectorErrors: true },
      redactSecrets: false,
      redactPii: false,
    },
  });
}

/** The text of a small plain file; anything else, such as a pipe of that name, is not opened. */
function smallFile(file: string): string {
  const info = lstatSync(file);
  if (!info.isFile() || info.size > 4_096) throw new Error("no small plain file");
  return readFileSync(file, "utf8");
}

/**
 * The project a chat belongs to: its git project by its real path, else its folder. A work tree belongs to the project it was made from, so a
 * helper that works in one has the same rules.
 */
export function ruleProject(workspaceRoot: string): string {
  const root = resolveGitRoot(workspaceRoot) ?? workspaceRoot;
  try {
    const [, named] = /^gitdir: (.+)$/mu.exec(smallFile(path.join(root, ".git"))) ?? [];
    if (named === undefined) return resolveDirectoryKey(root);
    const own = path.resolve(root, named.trim());
    const [git, trees] = [path.dirname(path.dirname(own)), path.basename(path.dirname(own))];
    // The project knows its work trees: one that only says so belongs to itself.
    const back = path.resolve(own, smallFile(path.join(own, "gitdir")).trim());
    if (
      trees === "worktrees" &&
      path.basename(git) === ".git" &&
      realpathSync(back) === realpathSync(path.join(root, ".git"))
    )
      return resolveDirectoryKey(path.dirname(git));
  } catch {
    // A folder of its own `.git`, or none.
  }
  return resolveDirectoryKey(root);
}

const onOneLine = (text: string): string => text.replace(/\s+/gu, " ").trim();
const folded = (text: string): string => onOneLine(text).toLowerCase();

/** The words of each rule that is there, by its name: a card names the one that goes. */
const wordsOfNames = new Map<string, string>();
export const ruleNamed = (name: string): string | undefined => wordsOfNames.get(name);

function toRule(record: MemoryRecord, number: number): Rule {
  const { metadata } = record;
  const places = placesNamed(record.content, metadata && ownField(metadata, "places"));
  return {
    id: record.id,
    name: String(number),
    words: record.content,
    ...(ownField(record, "workspaceId") === EVERY_CHAT
      ? {}
      : { project: ownField(record, "workspaceId") ?? "" }),
    ...(places.length === 0 ? {} : { places }),
  };
}

/** The highest number of each file that this program has seen: a chat can still hold an old list, so a number does not come back for another rule. */
const highest = new Map<string, number>();

/** Each with the number that it was saved with. Two windows that saved at the same moment took the same one: there the later rule counts on. */
function numbered(records: readonly MemoryRecord[]): readonly Rule[] {
  const taken = new Set<number>();
  const numbers = records.map(({ metadata }) => {
    const number = metadata === undefined ? undefined : ownField(metadata, "number");
    if (!Number.isSafeInteger(number) || (number as number) < 1 || taken.has(number as number))
      return undefined;
    taken.add(number as number);
    return number as number;
  });
  let last = Math.max(0, ...taken);
  return records.map((record, nth) => toRule(record, numbers[nth] ?? (last += 1)));
}

const bySaving = (one: MemoryRecord, other: MemoryRecord): number =>
  one.createdAt.localeCompare(other.createdAt) || one.id.localeCompare(other.id);

async function ownRecords(
  store: FileMemoryStore,
  userId: string | undefined,
): Promise<readonly MemoryRecord[]> {
  const all = await store.list();
  return all
    .filter(
      (record) =>
        record.tags?.includes(RULE_TAG) === true && ownField(record, "ownerId") === userId,
    )
    .sort(bySaving);
}

/** Every rule of this person, also those of other projects, in the order they were saved. */
export async function allRules({
  env,
  whose,
}: Pick<RulePlace, "env" | "whose">): Promise<readonly Rule[]> {
  const isThere = existsSync(rulesFile(env)); // most people have none: nothing is opened then
  const rules = isThere ? numbered(await ownRecords(openRules(env), whose)) : [];
  highest.set(
    rulesFile(env),
    Math.max(highest.get(rulesFile(env)) ?? 0, ...rules.map(({ name }) => Number(name))),
  );
  wordsOfNames.clear();
  for (const { name, words } of rules) wordsOfNames.set(name, words);
  return rules;
}

/** The rules that go along with every message of this chat, in the order they were saved. */
export async function rulesHere(place: RulePlace): Promise<readonly Rule[]> {
  const rules = ofProject(place, await allRules(place));
  holdPlaces(rules, place.workspaceRoot);
  return rules;
}

/** What stands for the words of a rule where somebody else than its owner could read them. */
export const WORDS_LEFT_OUT = "leave this place as it is";
/** The places of the rules are asked about from here on, without the words of any rule. */
export async function holdPlacesOnly(place: RulePlace): Promise<void> {
  const rules = ofProject(place, await allRules(place));
  wordsOfNames.clear();
  holdPlaces(
    rules.map((rule) => ({ ...rule, words: WORDS_LEFT_OUT })),
    place.workspaceRoot,
  );
}

function ofProject(place: RulePlace, rules: readonly Rule[]): readonly Rule[] {
  if (rules.length === 0) return rules;
  const here = ruleProject(place.workspaceRoot);
  return rules.filter(({ project }) => project === undefined || project === here);
}

/** About four characters to a token, and one for each character of a script that has no spaces. */
const tokensOf = (rules: readonly Rule[]): number =>
  Math.ceil(rules.reduce((sum, { words }) => sum + 4 + Buffer.byteLength(words, "utf8"), 0) / 4);

/** Saves one rule and reads it back. `replaces`: the names of rules that it takes the place of. */
export async function saveRule(
  place: RulePlace,
  said: {
    readonly words: string;
    readonly everyChat: boolean;
    readonly replaces?: readonly string[];
    readonly places?: readonly string[];
  },
): Promise<SavedRule> {
  const words = onOneLine(said.words);
  if (words === "") return { kind: "not-saved", reason: "empty" };
  if (words.length > LONGEST_RULE) return { kind: "not-saved", reason: "too-long" };
  if (holdsUnseen(words)) return { kind: "not-saved", reason: "unseen" };
  const project = said.everyChat ? undefined : ruleProject(place.workspaceRoot);
  const here = await rulesHere(place);
  const held = here.find(
    (rule) => rule.project === project && folded(rule.words) === folded(words),
  );
  if (held !== undefined) return { kind: "saved", rule: held, isNew: false, replaced: [] };
  const replaced = here.filter(({ id, name }) =>
    [id, name].some((called) => said.replaces?.includes(called) === true),
  );
  const stay = here.filter((rule) => !replaced.includes(rule));
  const next: Rule = { id: "", name: "", words, ...(project === undefined ? {} : { project }) };
  if (stay.length >= MOST_RULES || tokensOf([...stay, next]) > MOST_TOKENS)
    return { kind: "full", rules: stay };
  const store = openRules(place.env);
  const number = 1 + (highest.get(rulesFile(place.env)) ?? 0);
  let stored: MemoryRecord;
  try {
    stored = await store.put({
      scope: place.whose === undefined ? "workspace" : "user",
      ...(place.whose === undefined ? {} : { ownerId: place.whose }),
      workspaceId: project ?? EVERY_CHAT,
      content: words,
      tags: [RULE_TAG],
      importance: 1,
      metadata: { number, ...(said.places?.length ? { places: [...said.places] } : {}) },
    });
  } catch (error) {
    const isKey = (error as { readonly code?: unknown }).code === "MEMORY_WRITE_BLOCKED";
    return { kind: "not-saved", reason: isKey ? "holds-key" : "not-kept" };
  }
  if (stored.content !== words || !(await checkMemoryDurability(store, stored.id)).durable) {
    await store.delete(stored.id).catch(() => undefined);
    return { kind: "not-saved", reason: "not-kept" };
  }
  for (const { id, name } of replaced) {
    await store.delete(id);
    wordsOfNames.delete(name);
  }
  highest.set(rulesFile(place.env), number);
  wordsOfNames.set(String(number), words);
  const rule = toRule(stored, number);
  holdPlaces([...stay, rule], place.workspaceRoot); // it holds for the next step already
  return { kind: "saved", rule, isNew: true, replaced };
}

/** Takes one rule away; false when it is not there, or still is. */
export async function removeRule(
  place: Pick<RulePlace, "env" | "whose">,
  id: string,
): Promise<boolean> {
  if (!existsSync(rulesFile(place.env))) return false;
  const store = openRules(place.env);
  if (!(await ownRecords(store, place.whose)).some((record) => record.id === id)) return false;
  await store.delete(id);
  return !(await ownRecords(openRules(place.env), place.whose)).some((record) => record.id === id);
}

/** The rules as they stand at the end of the instructions; "" without any. The same bytes as long as no rule changed, so a vendor's cache holds them. */
export function rulesSection(rules: readonly Rule[]): string {
  if (rules.length === 0) return "";
  const lines = rules.map(
    ({ name, words, project, places }) =>
      `- [${name}] ${project === undefined ? "every chat" : "this project"}: ${JSON.stringify(words)}${places === undefined ? "" : ASKED_ABOUT_THERE}`,
  );
  return [RULES_HEADER, ...lines].join("\n");
}

/** The rules of one chat, for its screens. */
export interface ChatRules {
  readonly place: RulePlace;
  readonly here: () => Promise<readonly Rule[]>;
  readonly remove: (id: string) => Promise<boolean>;
}

export const rulesAt = (place: RulePlace): ChatRules => ({
  place,
  here: () => rulesHere(place),
  remove: async (id) => {
    const isGone = await removeRule(place, id);
    await rulesHere(place);
    return isGone;
  },
});

export const chatRules = (
  env: NodeJS.ProcessEnv,
  workspaceRoot: string,
  whose: string | undefined,
): ChatRules => rulesAt({ env, workspaceRoot, whose });
