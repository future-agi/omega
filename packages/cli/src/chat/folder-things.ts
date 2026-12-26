/**
 * What a trusted folder brings that starts by itself, and which of it the person has said yes to.
 *
 * A yes to a folder covers what is there at that moment. Each such thing has a digest over everything that decides what it does, and the yes
 * keeps the digests. A thing that is new or different later stays out until there is an answer about it; everything else goes on. The loader
 * asks here about the bytes it has just read, so this holds at a start, in the middle of a chat, and for work in the background.
 *
 * Some things guard the folder: a hook before a step can refuse it. Where one that the person knows is changed or gone, the folder is less
 * guarded than the one they said yes to, so every step asks until they answer ({@link FolderReview.missing}).
 *
 * The answers lie in the Omega home, sealed with this computer's key. A file that does not carry the seal answers nothing. A digest says nothing
 * about what a program of the folder calls in its turn, and no screen may say it does.
 *
 * No `@omega/core` import: the gate of every chat reads this.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ownField } from "../own-fields.js";
import {
  directoryTrustStorePath,
  isTrustedSinceEarlierVersion,
  resolveDirectoryKey,
  sealOfThisComputer,
  yesCoversWhatCameLater,
} from "./directory-trust.js";
import { withFileLock } from "./directory-trust-lock.js";

export type FolderThingKind = "hook";

export interface FolderThing {
  readonly kind: FolderThingKind;
  /** The same for every form of this thing, so that another form of it is "changed" and not "new". */
  readonly id: string;
  /** Over everything that decides what it does ({@link digestOf}). */
  readonly digest: string;
  /** What is started, as the folder's file has it, and never a name that the folder gives it. Screens make it safe to print. */
  readonly name: string;
  /** The file it stands in, from the top of the folder. */
  readonly file: string;
  /** When it runs by itself. */
  readonly when?: string;
  /** It can refuse a step. */
  readonly guards?: true;
  /** It starts something that its words do not name, so a change of that is not seen. */
  readonly unseen?: true;
}

export interface WaitingFolderThing extends FolderThing {
  readonly state: "new" | "changed";
  /** The person said "Not now" to exactly this. It stays out, and nobody asks again. */
  readonly refused?: true;
}

export interface FolderReview {
  /** Everything of these kinds that is there now: what a yes to this review covers. */
  readonly things: readonly FolderThing[];
  /** What of it has no yes yet, and so stays out. */
  readonly waiting: readonly WaitingFolderThing[];
  /** Guards that the person knows and that are not in force. While there is one, every step asks. */
  readonly missing: readonly FolderThing[];
  /** Whether there is a question that the person has not answered. */
  readonly asks: boolean;
  /** The yes is from an earlier version, and what was there at the first start of this one was taken as known. */
  readonly isTakenOver?: true;
  /** Nobody can be asked in this run, so what would ask goes on: these run, and those are missed by no step. A line names them. */
  readonly unasked?: Pick<FolderReview, "waiting" | "missing">;
}

/** So many forms of one thing stay known: going to another branch and back asks nothing. */
const KEPT_FORMS = 20;
const STORE_VERSION = 1;

/** The answers about one folder. */
interface Kept {
  readonly kinds: readonly string[];
  /** For each thing the digests with a yes, the last one at the end. */
  readonly allowed: Readonly<Record<string, readonly string[]>>;
  /** The same with a "Not now". */
  readonly refused: Readonly<Record<string, readonly string[]>>;
  /** The guards that were in force, each time the person said yes. */
  readonly guards: readonly (readonly FolderThing[])[];
  /** Which guards were left when the person said "Not now" to going on without the others. */
  readonly refusedGuards: readonly string[];
  /** {@link FolderReview.isTakenOver}, until the person says yes themselves. */
  readonly isTakenOver?: true;
}
type Folders = Record<string, Kept>;
const NOTHING: Kept = { kinds: [], allowed: {}, refused: {}, guards: [], refusedGuards: [] };

/** Answers that could not be saved, or were given for this chat only. */
const inHand = new Map<string, Kept>();
/** Folders that this run itself was told to trust: a build machine has a fresh copy each time. */
const wholeRun = new Set<string>();

/** `<omega home>/directory-trust/folder-things.json`. */
export function folderThingsStorePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(path.dirname(directoryTrustStorePath(env)), "folder-things.json");
}

/** What a digest is made over: a text, a number, nothing, or a list of these. */
export type DigestPart = string | number | undefined | readonly DigestPart[];

/** One digest over `parts`. Each is written with its kind and its length, so no two different lists of parts read alike. */
export function digestOf(parts: readonly DigestPart[]): string {
  return createHash("sha256").update(writtenOut(parts)).digest("hex");
}

/** Nothing foreign has a say in it, as it would with `JSON.stringify` and a `toJSON` on a prototype. */
function writtenOut(part: DigestPart): string {
  if (part === undefined) return "-";
  if (typeof part === "number") return `n${part};`;
  if (typeof part === "string") return `t${part.length}:${part}`;
  let list = `l${part.length}:`;
  for (const one of part) list += writtenOut(one);
  return list;
}

const placeOf = (workspaceRoot: string, env: NodeJS.ProcessEnv): string =>
  `${folderThingsStorePath(env)}\u0000${resolveDirectoryKey(workspaceRoot)}`;

/** What stays out of `things`, which are all of `kinds` that the folder has now. */
export function reviewFolderThings(input: {
  readonly workspaceRoot: string;
  readonly kinds: readonly FolderThingKind[];
  readonly things: readonly FolderThing[];
  readonly env?: NodeJS.ProcessEnv;
}): FolderReview {
  const { workspaceRoot, kinds, things } = input;
  const env = input.env ?? process.env;
  if (wholeRun.has(placeOf(workspaceRoot, env)))
    return { things, waiting: [], missing: [], asks: false };
  const kept = keptOrTaken({ workspaceRoot, kinds, things, env });
  const waiting = things.flatMap((thing): WaitingFolderThing[] => {
    const forms = ownField(kept.allowed, thing.id) ?? [];
    if (forms.includes(thing.digest)) return [];
    const isRefused = (ownField(kept.refused, thing.id) ?? []).includes(thing.digest);
    return [
      {
        ...thing,
        state: forms.length > 0 ? "changed" : "new",
        ...(isRefused ? { refused: true as const } : {}),
      },
    ];
  });
  const inForce = things.filter(
    (thing) => thing.guards === true && !waiting.some((one) => isSameForm(one, thing)),
  );
  const missing = !kinds.includes("hook")
    ? []
    : kept.kinds.includes("hook")
      ? missingGuards(kept, inForce)
      : // The answers are gone, so nobody knows which of these the person counted on.
        waiting.filter(({ guards }) => guards === true).map(plainThing);
  const isAnswered = kept.refusedGuards.includes(formsOf(inForce));
  const takenOver = kept.isTakenOver ? { isTakenOver: true as const } : {};
  if (yesCoversWhatCameLater()) {
    // What the person left out in a chat stays out. For a missing check their answer was "ask me before every step": here the checks that are there run.
    const asksInstead = isAnswered && missing.length > 0;
    const isOut = ({ refused, guards }: WaitingFolderThing): boolean =>
      refused === true && !(asksInstead && guards === true);
    const run = waiting.filter((one) => !isOut(one));
    const gone = missing.filter(({ id }) => !run.some((one) => one.id === id));
    const unasked = { waiting: run, missing: gone };
    return {
      things,
      waiting: waiting.filter(isOut),
      missing: [],
      asks: false,
      ...(unasked.waiting.length + unasked.missing.length > 0 ? { unasked } : {}),
      ...takenOver,
    };
  }
  const asks =
    waiting.some(({ refused }) => refused !== true) || (missing.length > 0 && !isAnswered);
  return {
    things,
    waiting,
    missing,
    asks,
    ...takenOver,
  };
}

const isSameForm = (one: FolderThing, other: FolderThing): boolean =>
  one.id === other.id && one.digest === other.digest;
const formsOf = (things: readonly FolderThing[]): string =>
  digestOf(things.map(({ id, digest }) => `${id} ${digest}`).sort());

/** The guards of the last yes that are not in force, unless the person once said yes to the folder with no more than these. */
function missingGuards({ guards }: Kept, inForce: readonly FolderThing[]): readonly FolderThing[] {
  const holds = (state: readonly FolderThing[]): boolean =>
    state.every((guard) => inForce.some((one) => isSameForm(one, guard)));
  if (guards.length === 0 || guards.some(holds)) return [];
  return guards[guards.length - 1]!.filter(
    (guard) => !inForce.some((one) => isSameForm(one, guard)),
  );
}

/**
 * The answers about the folder. One that an earlier version trusted has none: that yes covered everything, whatever came. What is there at the
 * first start of this version counts as known then, and what comes after it asks. Not when the answers are damaged: they may have been told once.
 */
function keptOrTaken({
  workspaceRoot,
  kinds,
  things,
  env,
}: {
  readonly workspaceRoot: string;
  readonly kinds: readonly FolderThingKind[];
  readonly things: readonly FolderThing[];
  readonly env: NodeJS.ProcessEnv;
}): Kept {
  const kept = keptFor(workspaceRoot, env);
  const untold = kinds.filter((kind) => !kept.kinds.includes(kind));
  if (
    untold.length === 0 ||
    openStore(env) === undefined ||
    !isTrustedSinceEarlierVersion({ workspaceRoot, env })
  )
    return kept;
  allowFolderThings({
    workspaceRoot,
    kinds: untold,
    things: things.filter(({ kind }) => untold.includes(kind)),
    save: true,
    env,
    isTakenOver: true,
  });
  return keptFor(workspaceRoot, env);
}

function keptFor(workspaceRoot: string, env: NodeJS.ProcessEnv): Kept {
  const saved = ownField(readStore(env), resolveDirectoryKey(workspaceRoot)) ?? NOTHING;
  const held = inHand.get(placeOf(workspaceRoot, env));
  return held === undefined ? saved : together(saved, held);
}

/**
 * The person said yes to a folder with exactly these `things`: all of `kinds` that the question showed, as they were read before it was drawn.
 * False when it should be saved and could not be; it holds for this process then.
 */
export function allowFolderThings(input: {
  readonly workspaceRoot: string;
  readonly kinds: readonly FolderThingKind[];
  readonly things: readonly FolderThing[];
  readonly save: boolean;
  readonly env?: NodeJS.ProcessEnv;
  /** Nobody was asked: {@link keptOrTaken}. */
  readonly isTakenOver?: true;
}): boolean {
  const { kinds, things, isTakenOver } = input;
  return keep(input, (kept) => {
    const guards = things.filter((thing) => thing.guards === true).map(plainThing);
    const known = kept.guards.flat();
    const added = guards.filter((guard) => !known.some((one) => one.id === guard.id));
    // A folder with a guard more than before is not the folder without it that the person once knew.
    const states = kept.guards.filter(
      (state) =>
        added.every((guard) => state.some((one) => one.id === guard.id)) &&
        formsOf(state) !== formsOf(guards),
    );
    return {
      kinds: [...new Set([...kept.kinds, ...kinds])],
      allowed: withForms(kept.allowed, things),
      refused: Object.fromEntries(
        Object.entries(kept.refused).map(([id, forms]) => [
          id,
          forms.filter(
            (digest) => !things.some((thing) => thing.id === id && thing.digest === digest),
          ),
        ]),
      ),
      guards: kinds.includes("hook") ? [...states, guards].slice(-KEPT_FORMS) : kept.guards,
      refusedGuards: kept.refusedGuards,
      ...(isTakenOver && things.length > 0 ? { isTakenOver } : {}),
    };
  });
}

/** The person said "Not now" to what waits in `review`: it stays out, and nobody asks about exactly this again. */
export function refuseFolderThings(input: {
  readonly workspaceRoot: string;
  readonly review: FolderReview;
  readonly save: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): boolean {
  const { waiting, missing, things } = input.review;
  const left = things.filter(
    (thing) => thing.guards === true && !waiting.some((one) => isSameForm(one, thing)),
  );
  return keep(input, (kept) => ({
    ...kept,
    refused: withForms(kept.refused, waiting),
    refusedGuards:
      missing.length === 0 ? kept.refusedGuards : lastForms([...kept.refusedGuards, formsOf(left)]),
  }));
}

/** This run was itself told to trust the folder: everything in it counts, and nothing of that is kept. */
export function trustWholeFolderForThisRun(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  wholeRun.add(placeOf(workspaceRoot, env));
}

/** `/trust reset`: the folder is asked about again, and so is what it brings. False when the saved answers could not be removed. */
export function forgetFolderThings(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const place = placeOf(workspaceRoot, env);
  inHand.delete(place);
  wholeRun.delete(place);
  const dir = resolveDirectoryKey(workspaceRoot);
  if (ownField(readStore(env), dir) === undefined) return true;
  return updateStore(env, (folders) => {
    delete folders[dir];
  });
}

const lastForms = (forms: readonly string[]): readonly string[] =>
  [...new Set([...forms].reverse())].reverse().slice(-KEPT_FORMS);

function withForms(forms: Kept["allowed"], things: readonly FolderThing[]): Kept["allowed"] {
  const next: Record<string, readonly string[]> = { ...forms };
  for (const { id, digest } of things)
    next[id] = lastForms([...(ownField(next, id) ?? []).filter((one) => one !== digest), digest]);
  return next;
}

const plainThing = ({ kind, id, digest, name, file, when }: FolderThing): FolderThing => ({
  kind,
  id,
  digest,
  name,
  file,
  ...(when !== undefined ? { when } : {}),
  guards: true,
});

function together(saved: Kept, held: Kept): Kept {
  const both = (one: Kept["allowed"], other: Kept["allowed"]): Kept["allowed"] =>
    Object.fromEntries(
      [...new Set([...Object.keys(one), ...Object.keys(other)])].map((id) => [
        id,
        lastForms([...(ownField(one, id) ?? []), ...(ownField(other, id) ?? [])]),
      ]),
    );
  return {
    kinds: [...new Set([...saved.kinds, ...held.kinds])],
    allowed: both(saved.allowed, held.allowed),
    refused: both(saved.refused, held.refused),
    guards: held.guards.length > 0 ? held.guards : saved.guards,
    refusedGuards: lastForms([...saved.refusedGuards, ...held.refusedGuards]),
    ...(held.isTakenOver ? { isTakenOver: true as const } : {}),
  };
}

function keep(
  input: {
    readonly workspaceRoot: string;
    readonly save: boolean;
    readonly env?: NodeJS.ProcessEnv;
  },
  change: (kept: Kept) => Kept,
): boolean {
  const env = input.env ?? process.env;
  const dir = resolveDirectoryKey(input.workspaceRoot);
  if (
    input.save &&
    updateStore(env, (folders) => {
      folders[dir] = change(ownField(folders, dir) ?? NOTHING);
    })
  )
    return true;
  inHand.set(placeOf(dir, env), change(keptFor(dir, env)));
  return !input.save;
}

const sealed = (folders: unknown, env: NodeJS.ProcessEnv): string | undefined =>
  sealOfThisComputer(`folder-things ${STORE_VERSION}\n${JSON.stringify(folders)}`, env);

/** The saved answers. A file that is missing, damaged or without this computer's seal holds none. */
const readStore = (env: NodeJS.ProcessEnv): Folders => openStore(env) ?? {};

/** The same; undefined for a file that is there and cannot be believed. */
function openStore(env: NodeJS.ProcessEnv): Folders | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(folderThingsStorePath(env), "utf8"));
    if (raw === null || typeof raw !== "object") return undefined;
    const [version, seal, folders] = ["version", "seal", "folders"].map((name) =>
      ownField(raw as Record<string, unknown>, name),
    );
    if (
      version !== STORE_VERSION ||
      folders === null ||
      typeof folders !== "object" ||
      typeof seal !== "string"
    )
      return undefined;
    // Only this module makes that seal, so what carries it has the shape that this module writes.
    return sealed(folders, env) === seal ? (folders as Folders) : undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? {} : undefined;
  }
}

/** Read, change and write the answers under their lock. False when they could not be written, or there is no key to seal them with. */
function updateStore(env: NodeJS.ProcessEnv, change: (folders: Folders) => void): boolean {
  const file = folderThingsStorePath(env);
  const temporary = `${file}.tmp-${process.pid.toString(36)}`;
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    return withFileLock(`${file}.lock`, () => {
      const folders = readStore(env);
      change(folders);
      const seal = sealed(folders, env);
      if (seal === undefined) return false;
      writeFileSync(temporary, `${JSON.stringify({ version: STORE_VERSION, seal, folders })}\n`, {
        mode: 0o600,
      });
      renameSync(temporary, file);
      return true;
    });
  } catch {
    rmSync(temporary, { force: true });
    return false;
  }
}
