import {
  type Stats,
  accessSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  promises,
  readdirSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { connectBaseHomeDir } from "../connect/store.js";
import { isInContainer } from "./in-container.js";
import { leaveOut, newFileIn, noteOpenHome, othersHave, shownForShell } from "./omega-dir.js";

/**
 * Every file and folder that Omega reads directly in its home (`OMEGA_HOME`, else `~/.omega`, and each profile's folder).
 * Whoever can put one of them there says what Omega does, whom it trusts or what it remembers. A new one belongs here:
 * home-entries-confinement.test.ts looks for names that are missing.
 */
export const HOME_ENTRIES: readonly string[] = [
  "AGENTS.md",
  "account.json",
  "acp-sessions",
  "approval-rules.key",
  "auth.json",
  "aws-profile.json",
  "backups",
  "brain",
  "bring-over-told",
  "browser-profiles",
  "chat-answers",
  "chat-first-touch-hints.json",
  "chat-folders",
  "chat-input-history.jsonl",
  "chat-model-choice.json",
  "chats-apart",
  "compile-cache",
  "composer-drafts",
  "config.json",
  "connect.json",
  "container-sandboxes",
  "default-model-notices.json",
  "deploy-targets.json",
  "directory-trust",
  "directory-trust.key",
  "earlier-chats.json",
  "feature-reset-receipts.json",
  "first-start.json",
  "gateway",
  "gateway-dedupe.json",
  "gateway-identity.json",
  "gateway-pairing.json",
  "gateway-replies.json",
  "gateway-salt",
  "gateway.json",
  "hook.key",
  "journal-corroboration",
  "kept",
  "kept-levels.json",
  "limit-cooldowns.json",
  "live-session-messages",
  "live-sessions",
  "local-deploy-ledger.json",
  "local-deploy-secrets",
  "local-deploy.key",
  "local-diagnostics.key",
  "mcp-map-servers.json",
  "mcp-oauth-receipts.json",
  "mcp-receipts",
  "mcp-secrets.json",
  "mcp-servers.json",
  "mcp-surface.json",
  "mcp-surface.key",
  "mcp-tokens.json",
  "memory-facts",
  "memory-keys",
  "memory-store-keys",
  "model-list.json",
  "models-dev.json",
  "models.json",
  "models.yaml",
  "models.yml",
  "notify-settings.json",
  "pairing",
  "pairing.key",
  "permission-profiles.json",
  "plain-start",
  "plugin-approvals.json",
  "plugin-hook-approvals.json",
  "plugin-secrets.json",
  "plugin-sources",
  "plugins.json",
  "profiles",
  "profiles.json",
  "profiles.key",
  "providers.json",
  "registry-install-history.json",
  "restart",
  "rules",
  "session-handoff.key",
  "session-receipt-signing.key",
  "skill-signing.key",
  "skills",
  "skills-journal.key",
  "society-copies",
  "society-runs.sqlite",
  "state",
  "state-copies",
  "state-version.json",
  "store.key",
  "telemetry-queue.json",
  "telemetry.json",
  "themes",
  "trajectories",
  "tui-keymap.json",
  "tui-preferences.json",
  "undo-copies",
  "update-check.json",
  "user-memory.json",
  "workflows",
  "world-import.key",
];

/**
 * Entries that are looked at from outside only: work of the past, which can be big and is read only when a person asks
 * for it, and the compile cache, which checks its own content before each use. Every other folder is entered.
 */
export const NOT_ENTERED: ReadonlySet<string> = new Set([
  "acp-sessions",
  "backups",
  "browser-profiles",
  "chats-apart",
  "compile-cache",
  "container-sandboxes",
  "kept",
  "live-sessions",
  "mcp-receipts",
  "society-copies",
  "state-copies",
  "undo-copies",
]);
/**
 * What Omega can do without. When it belongs to another account, as after a move to a new computer, Omega starts, uses
 * nothing of it (`isLeftOut` in omega-dir.ts) and says so. Everything else there ends the start.
 */
const CAN_BE_LEFT_OUT: ReadonlyMap<string, string> = new Map([
  ["kept-levels.json", "the kept permission levels"],
  ["rules", "the saved rules"],
]);
/** How far into a folder: `skills/<name>/scripts/<file>` is the deepest that Omega's own files lie. */
const LEVELS = 3;
/** So many questions are put to a slow drive at once, in the whole look. */
const AT_ONCE = 32;
/**
 * After each so many questions: is the drive a slow one? Then most answers took their time. One that took long may be
 * the program's own, which has just started.
 */
const SAMPLE = 8;
const SLOW_OF_SAMPLE = 5;
const SLOW_ANSWER_MS = 0.15;

/**
 * {@link checkHomeEntries} for a command line. Only a page of help or the version is printed without it: `help` as a later
 * word, or `--help` after `--` or with `--json`, may be a value of a command that runs.
 */
export async function checkHomeBefore(args: readonly string[]): Promise<void> {
  const [first] = args;
  if (first === undefined || /^(?:help|version|-h|-v|--help|--version)$/u.test(first)) return;
  const end = args.indexOf("--");
  const own = end < 0 ? args : args.slice(0, end);
  if (own.some((arg) => arg === "--help" || arg === "-h") && !own.includes("--json")) return;
  // The quick commands ask, and then the others do: one look is enough for a start, and one line about it.
  const home = connectBaseHomeDir(process.env);
  if (looked?.home !== home) looked = { home, end: checkHomeEntries(process.env) };
  await looked.end;
}
let looked: { readonly home: string; readonly end: Promise<void> } | undefined;

/**
 * Before a command starts: nobody else decides what Omega does. Whoever puts a file into a folder that others can write in
 * leaves their own name on it, also when the folder is closed later. So an entry that belongs to neither this user nor
 * root ends the start, in the home, in each profile and in the folders there, except for what Omega can do without
 * ({@link CAN_BE_LEFT_OUT}). The owner of a home that nobody else can write in counts too. An entry of this user that
 * others can write loses that right. Where the disk knows no rights, one line on stderr says so instead. What somebody
 * puts there while Omega runs is not seen.
 *
 * Nobody is kept from starting by files that are only numbered differently: those that `sudo omega` left, those of a
 * container and those on a drive that gives every file one owner. What Omega cannot read of them is named in one line.
 *
 * Every entry is looked at each time. A disk in the computer is asked one question after the other, which is the fastest
 * way there. A drive in the network needs a while for each answer, so what is left then is asked at once.
 */
export async function checkHomeEntries(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const user = process.getuid?.();
  if (user === undefined) return; // Windows
  const home = connectBaseHomeDir(env);
  const folder = entryAt(home, "follow");
  if (folder === undefined) return; // not there yet
  const known = new Set([user, 0, ...(othersHave(folder, 2) ? [] : [folder.uid])]);
  const canBeEntered = othersHave(folder, 3);
  const foreign: Owners = new Map();
  const closed: Owners = new Map(); // what this user should be able to read, and cannot
  const without = new Map<Optional, Set<number>>(); // what belongs to another account and is not used
  let container: boolean | undefined;
  const inContainer = (): boolean => (container ??= isInContainer(env));

  /** Judges one place, and says whether what lies in it is to be looked at too. */
  const judge = ({ entry, at, levels, optional }: Place, info: Stats | undefined): boolean => {
    if (info === undefined) return false;
    if (info.uid !== user) {
      const counts = known.has(info.uid) || inContainer();
      if (!counts && optional !== undefined) {
        without.set(optional, (without.get(optional) ?? new Set()).add(info.uid));
        return false;
      }
      // Whoever made a link can put a file where it leads, also later. So it counts, wherever that is.
      const opens = info.isSymbolicLink() || (counts && (info.mode & 0o4) !== 0) || isReadable(at);
      if (counts !== opens) {
        const found = counts ? closed : foreign;
        found.set(entry, (found.get(entry) ?? new Set()).add(info.uid));
      }
      if (!counts || !opens) return false;
    }
    const mayChange = info.uid === user && canBeEntered && !info.isSymbolicLink();
    if (mayChange && othersHave(info, 2)) takeWriteAway(at, info, home);
    return levels > 0 && info.isDirectory();
  };
  const places: Place[] = HOME_ENTRIES.map((name) => ({
    entry: name,
    at: path.join(home, name),
    levels: NOT_ENTERED.has(name) || name === "profiles" ? 0 : LEVELS,
    ...optionalAt(home, name),
  }));
  // Each profile has a home of its own. Which one counts is decided later, and in more than one place.
  const profiles = path.join(home, "profiles");
  for (const profile of namesIn(profiles)) {
    places.push({ entry: "profiles", at: path.join(profiles, profile), levels: 0 });
    for (const name of HOME_ENTRIES)
      places.push({
        entry: "profiles",
        at: path.join(profiles, profile, name),
        levels: NOT_ENTERED.has(name) ? 0 : LEVELS,
        ...optionalAt(path.join(profiles, profile), name, "profiles/*/"),
      });
  }
  const left = lookInTurn(places, judge);
  if (left.length > 0) await lookAtOnce(left, judge);
  if (foreign.size > 0 || without.size > 0) {
    const trusted = ["1", "true", "yes", "on"].includes(
      env.OMEGA_TRUST_HOME?.trim().toLowerCase() ?? "",
    );
    if (!trusted && !givesFilesAnotherOwner(home, user)) {
      if (foreign.size > 0) throw new Error(refusal(home, foreign, without));
      for (const { at } of without.keys()) leaveOut(at);
      process.stderr.write(startsWithout(home, without, user));
    }
  }
  if (closed.size > 0) process.stderr.write(cannotRead(home, closed, user, inContainer()));
}

/** Entries of the home, and who owns what is there or lies in them. */
type Owners = Map<string, Set<number>>;

interface Place {
  /** The entry of the home that it is or lies in. */
  readonly entry: string;
  readonly at: string;
  /** How far to look into it. */
  readonly levels: number;
  /** What it is or lies in, when Omega can do without that. */
  readonly optional?: Optional;
}
/** What is not used, and whose it is. */
type WithoutThese = ReadonlyMap<Optional, ReadonlySet<number>>;
interface Optional {
  readonly at: string;
  readonly what: string;
  /** For a command in the home. The name of a profile is somebody's own word, so it is not repeated. */
  readonly named: string;
}
function optionalAt(folder: string, name: string, before = ""): Pick<Place, "optional"> {
  const what = CAN_BE_LEFT_OUT.get(name);
  return what === undefined
    ? {}
    : { optional: { at: path.join(folder, name), what, named: `${before}${name}` } };
}
type Judge = (place: Place, info: Stats | undefined) => boolean;

const inside = (place: Place, names: readonly string[]): readonly Place[] =>
  names.map((name) => ({ ...place, at: path.join(place.at, name), levels: place.levels - 1 }));

/** One question after the other. Returns what is left as soon as the answers take long. */
function lookInTurn(places: readonly Place[], judge: Judge): readonly Place[] {
  const left = [...places];
  let slow = 0;
  for (let asked = 1; ; asked += 1) {
    const place = left.pop();
    if (place === undefined) return left;
    const since = performance.now();
    const info = entryAt(place.at);
    if (performance.now() - since > SLOW_ANSWER_MS) slow += 1;
    if (judge(place, info)) for (const one of inside(place, namesIn(place.at))) left.push(one);
    if (asked % SAMPLE !== 0) continue;
    if (slow >= SLOW_OF_SAMPLE) return left;
    slow = 0;
  }
}

/** Up to {@link AT_ONCE} questions at the same time. */
async function lookAtOnce(places: readonly Place[], judge: Judge): Promise<void> {
  let open = 0;
  const waiting: (() => void)[] = [];
  const ask = async <T>(request: () => Promise<T>, otherwise: T): Promise<T> => {
    if (open >= AT_ONCE) await new Promise<void>((resolve) => waiting.push(resolve));
    else open += 1;
    try {
      return await request();
    } catch {
      return otherwise;
    } finally {
      const next = waiting.shift(); // it takes this place
      if (next === undefined) open -= 1;
      else next();
    }
  };
  const look = async (place: Place): Promise<void> => {
    const info = await ask<Stats | undefined>(() => promises.lstat(place.at), undefined);
    if (!judge(place, info)) return;
    const names = await ask<readonly string[]>(() => promises.readdir(place.at), []);
    await Promise.all(inside(place, names).map(look));
  };
  // Node asks a disk with four threads, unless this is set before the first of these questions in the program. It is not
  // kept: the programs that Omega starts inherit nothing from here.
  const isChosen = process.env.UV_THREADPOOL_SIZE !== undefined;
  if (!isChosen) process.env.UV_THREADPOOL_SIZE = String(AT_ONCE);
  const done = Promise.all(places.map(look));
  if (!isChosen) delete process.env.UV_THREADPOOL_SIZE;
  await done;
}

/** Undefined also for a home that is a file (`OMEGA_HOME=/dev/null`) or that does not let this user through: Omega reads nothing there. */
function entryAt(place: string, link?: "follow"): Stats | undefined {
  try {
    return (link === "follow" ? statSync : lstatSync)(place, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

function namesIn(folder: string): readonly string[] {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}

/**
 * Whether a file that this user makes there now belongs to somebody else as well: some drives give every file one number
 * (NFS, volumes of a container). An owner says nothing there.
 */
function givesFilesAnotherOwner(home: string, user: number): boolean {
  const made = newFileIn(home);
  return made !== undefined && made.uid !== user;
}

/**
 * What this user cannot open says nothing to Omega, for example the private files of others who share the folder. A folder
 * that one may enter and not list still opens every file whose name is known.
 */
function isReadable(place: string): boolean {
  return [constants.R_OK, constants.X_OK].some((right) => {
    try {
      accessSync(place, right);
      return true;
    } catch {
      return false;
    }
  });
}

/** Through a handle: the entry could be another one by now, and a link would lead the change away. */
function takeWriteAway(place: string, seen: Stats, home: string): void {
  let opened: number | undefined;
  try {
    opened = openSync(place, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(opened);
    if (info.dev !== seen.dev || info.ino !== seen.ino) return;
    fchmodSync(opened, info.mode & 0o7777 & ~0o022);
    if (othersHave(fstatSync(opened), 2)) noteOpenHome(home);
  } catch {
    noteOpenHome(home); // the disk does not let anybody change rights
  } finally {
    if (opened !== undefined) closeSync(opened);
  }
}

const namesOf = (found: Owners): string => HOME_ENTRIES.filter((name) => found.has(name)).join(" ");
const ownersOf = (found: Owners): number[] => [
  ...new Set([...found.values()].flatMap((of) => [...of])),
];

/** One line, for files that `sudo omega` left, or that a container finds in its volume. */
function cannotRead(home: string, closed: Owners, user: number, inContainer: boolean): string {
  const folder = shownForShell(home);
  const names = namesOf(closed);
  const owners = ownersOf(closed).map((owner) => (owner === 0 ? "root" : `user ${owner}`));
  const [belong, it] = closed.size === 1 ? ["it belongs", "it"] : ["they belong", "them"];
  const why = `Omega cannot read ${names.replaceAll(" ", ", ")} in its home folder ${folder}, because ${belong} to ${owners.join(" and ")}`;
  return inContainer
    ? `${why} and Omega runs as user ${user}: \`cd ${folder} && chown -R ${user} ${names}\`, as root, changes that.\n`
    : `${why}: \`cd ${folder} && sudo chown -R ${user} ${names}\` makes ${it} yours.\n`;
}

/** One line, for what belongs to another account and is not used. */
function startsWithout(home: string, found: WithoutThese, user: number): string {
  const folder = shownForShell(home);
  const list = (one: "what" | "named") => [
    ...new Set([...found.keys()].map((place) => place[one]).sort()),
  ];
  const owners = [...new Set([...found.values()].flatMap((of) => [...of]))];
  return (
    `Omega does not use ${list("what").join(" and ")} in its home folder ${folder}, because they belong to user ${owners.join(" and user ")}. ` +
    `If they are yours, for example from another computer, \`cd ${folder} && sudo chown -R ${user} ${list("named").join(" ")}\` makes them yours again.\n`
  );
}

/**
 * Names only entries of {@link HOME_ENTRIES}: the names of what lies in them are somebody else's words. After a move everything
 * carries the old number, so the command that makes it all yours takes what is not used along; the one that deletes never does.
 */
function refusal(home: string, foreign: Owners, without: WithoutThese): string {
  const folder = shownForShell(home);
  const names = namesOf(foreign);
  const owners = ownersOf(foreign);
  const theirs = owners.map((owner) => `-user ${owner}`).join(" -o ");
  const sameOwner = [...without].filter(([, of]) => [...of].every((one) => owners.includes(one)));
  const keep = [names, ...new Set(sameOwner.map(([place]) => place.named).sort())].join(" ");
  return (
    `Omega did not start: another user of this computer put files into Omega's home folder ${folder} and could ` +
    `decide with them what it does. They are or lie in: ${names.replaceAll(" ", ", ")} (owner: user ${owners.join(", user ")}). ` +
    `If you know these files, for example from another computer, make them yours: \`cd ${folder} && sudo chown -R "$(id -u)" ${keep}\`. ` +
    `If you do not, this command deletes them, and with them the answers saved there: \`cd ${folder} && sudo find ${names} ${owners.length > 1 ? `\\( ${theirs} \\)` : theirs} -delete\`. ` +
    "For a volume whose files carry other numbers, set OMEGA_TRUST_HOME=1."
  );
}
