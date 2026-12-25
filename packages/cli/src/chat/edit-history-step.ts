/**
 * edit-history-step.ts: one /undo or one /redo, for both chats. A file is written only when it is as Omega left it, or
 * already as it is about to be. With `force` it is written anyway, after a copy of it was kept.
 */
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  fileOf,
  readNow,
  shownName,
  sidesOf,
  type ChatEditHistory,
  type FileNow,
} from "./edit-history-recorder.js";
import {
  CHANGED_BETWEEN,
  CHANGED_SINCE,
  DELETED_BEFORE_UNDO,
  DELETED_SINCE,
  NOT_IN_WORKSPACE,
  forceHint,
  keepCopy,
  keptCopyNote,
  landsInWorkspace,
} from "./edit-undo-copy.js";
import { changePinned, NotChanged } from "./pinned-file.js";
import type { ChatEditDelta, ChatEditReply, ChatEditSide } from "./types.js";

/** Files left alone together, and why. `retry`: it can work later. `force`: it can work with --force. */
export interface LeftFiles {
  readonly paths: readonly string[];
  readonly why: string;
  readonly retry: boolean;
  readonly force: boolean;
  /** The one of them the reason is about. */
  readonly at: string;
  /** The person, or something else, deleted that one. */
  readonly gone: boolean;
  /** They lie outside the open folder. */
  readonly outside: boolean;
}

export interface EditStep {
  readonly written: readonly string[];
  readonly removed: readonly string[];
  /** Those of `removed` whose file is back at the other end of its move: told once, by the place that gets it. */
  readonly leftByMove: readonly string[];
  /** Files that were already as this step wanted them. */
  readonly already: readonly string[];
  readonly left: readonly LeftFiles[];
  /** The copies `force` kept. */
  readonly copies: readonly string[];
  /** The answer it is about. */
  readonly reply: ChatEditReply | undefined;
  /** What the answer did to the files that are written and removed here. A moved file counts once. */
  readonly kinds: Readonly<Record<"changed" | "new" | "deleted" | "moved", number>>;
}

/** For a change that /undo took back: files that were deleted by then. /redo does not bring them back. */
const deletedBefore = new WeakMap<ChatEditDelta, readonly string[]>();

/** Changes that a command left alone and named. The next one tries them again, and goes past them when they still do not fit. */
const namedBefore = new WeakSet<ChatEditDelta>();

interface StepOptions {
  readonly workspaceRoot: string;
  readonly wholeReply: boolean;
  readonly force: boolean;
}

/** What /undo would take back now, all of one answer. Nothing changes. */
export const previewUndo = (
  history: Pick<ChatEditHistory, "undoStack">,
  workspaceRoot: string,
): EditStep | undefined =>
  stepEditHistory(
    "undo",
    { undoStack: [...history.undoStack], redoStack: [] },
    { workspaceRoot, wholeReply: true, force: false },
    true,
  );

/**
 * Takes back the last change, or with `wholeReply` all changes of the last answer that has any; for /redo, brings them
 * back. Undefined when there is none. All changes of one answer to one file go together or not at all. `dryRun`: only says
 * what it would do.
 */
export function stepEditHistory(
  command: "undo" | "redo",
  history: Pick<ChatEditHistory, "undoStack" | "redoStack">,
  options: StepOptions,
  dryRun = false,
): EditStep | undefined {
  const source = command === "undo" ? history.undoStack : history.redoStack;
  const passed: ChatEditDelta[] = [];
  let first: EditStep | undefined;
  for (;;) {
    const before = source.length;
    const { step, later } = stepOnce(command, history, options, dryRun);
    const isKnown =
      later.length > 0 &&
      later.every((edit) => namedBefore.has(edit)) &&
      step!.written.length + step!.removed.length + step!.already.length === 0;
    if (step !== undefined && !isKnown) {
      if (!dryRun) for (const edit of later) namedBefore.add(edit);
      source.push(...passed);
      return step;
    }
    first ??= step;
    if (step === undefined || before === later.length) {
      if (step !== undefined) source.splice(-later.length);
      source.push(...later, ...passed);
      return first;
    }
    passed.unshift(...source.splice(-later.length));
  }
}

/** `later`: the changes that stay on their stack, on top of it. */
function stepOnce(
  command: "undo" | "redo",
  history: Pick<ChatEditHistory, "undoStack" | "redoStack">,
  options: StepOptions,
  dryRun: boolean,
): { readonly step: EditStep | undefined; readonly later: readonly ChatEditDelta[] } {
  const [source, target] =
    command === "undo"
      ? [history.undoStack, history.redoStack]
      : [history.redoStack, history.undoStack];
  const reply = source.at(-1)?.reply;
  if (source.length === 0) return { step: undefined, later: [] };
  let count = 1;
  while (options.wholeReply && reply !== undefined && source.at(-1 - count)?.reply === reply)
    count += 1;
  const edits = source.splice(-count).reverse();

  const step = { written: [], removed: [], leftByMove: [], already: [], left: [], copies: [] } as {
    [Key in Exclude<keyof EditStep, "reply" | "kinds">]: EditStep[Key][number][];
  };
  const kinds = { changed: 0, new: 0, deleted: 0, moved: 0 };
  const done = new Set<ChatEditDelta>();
  const retry = new Set<ChatEditDelta>();
  for (const group of groupsOfOneFile(edits, options.workspaceRoot)) {
    const outcome = stepGroup(command, group, options, dryRun);
    if ("left" in outcome) {
      step.left.push(outcome.left);
      if (outcome.left.retry) for (const edit of group) retry.add(edit);
      continue;
    }
    for (const edit of group) done.add(edit);
    step.written.push(...outcome.written);
    step.removed.push(...outcome.removed);
    step.leftByMove.push(...outcome.leftByMove);
    step.already.push(...outcome.already);
    step.copies.push(...outcome.copies);
    for (const kind of ["changed", "new", "deleted", "moved"] as const)
      kinds[kind] += outcome.kinds[kind];
  }
  target.push(...edits.filter((edit) => done.has(edit)));
  const later = edits.filter((edit) => retry.has(edit)).reverse();
  source.push(...later);
  return { step: { ...step, reply, kinds }, later };
}

/** The changes in groups, each with all changes to its files; a move ties its two files together. */
function groupsOfOneFile(
  edits: readonly ChatEditDelta[],
  workspaceRoot: string,
): readonly (readonly ChatEditDelta[])[] {
  let groups: { readonly keys: ReadonlySet<string>; readonly edits: readonly ChatEditDelta[] }[] =
    [];
  for (const edit of edits) {
    const keys = sidesOf(edit).map((one) => fileOf(workspaceRoot, one));
    const its = groups.filter((group) => keys.some((key) => group.keys.has(key)));
    groups = [
      ...groups.filter((group) => !its.includes(group)),
      {
        keys: new Set([...its.flatMap((group) => [...group.keys]), ...keys]),
        edits: [...its.flatMap((group) => group.edits), edit],
      },
    ];
  }
  return groups.map((group) => edits.filter((edit) => group.edits.includes(edit)));
}

interface Content {
  /** Null is no file. */
  readonly bytes: string | Uint8Array | null;
  readonly mode?: number;
  readonly hash: string;
}

/** One file on its way through the changes of a group. */
interface Track {
  readonly path: string;
  readonly file: string;
  /** It lies outside the open folder, and the person had allowed the change. */
  readonly outside: boolean;
  readonly first: Content;
  readonly hashes: Set<string>;
  last: Content;
}

type GroupOutcome = { readonly left: LeftFiles } | Omit<EditStep, "left" | "reply">;

function stepGroup(
  command: "undo" | "redo",
  edits: readonly ChatEditDelta[],
  { workspaceRoot, force }: StepOptions,
  dryRun: boolean,
): GroupOutcome {
  const nameOf = (one: ChatEditSide): string => shownName(workspaceRoot, one);
  const paths = [...new Set(edits.flatMap(sidesOf).map(nameOf))];
  const leave = (
    at: string,
    why: string,
    retry = true,
    canForce = false,
    gone = false,
  ): GroupOutcome => ({
    left: {
      paths,
      why: paths.length === 1 ? why : `${at}: ${why}`,
      retry,
      force: canForce && !force,
      at,
      gone,
      outside: edits.every((edit) => edit.outside === true),
    },
  });
  const lost = edits.find((edit) => edit.cannotUndo !== undefined);
  if (lost !== undefined) return leave(nameOf(lost), lost.cannotUndo!, false);

  const deleted =
    command === "redo" ? edits.flatMap((edit) => deletedBefore.get(edit) ?? [])[0] : undefined;
  if (deleted !== undefined && !force) return leave(deleted, DELETED_BEFORE_UNDO, true, true, true);

  // Go through the changes in memory first. Nothing is written when one of them does not fit.
  const tracks = new Map<string, Track>();
  let between: string | undefined;
  for (const one of edits.flatMap(sidesOf)) {
    const [from, to] = [contentOf(one, command === "undo"), contentOf(one, command !== "undo")];
    const file = fileOf(workspaceRoot, one);
    const track = tracks.get(file) ?? {
      path: nameOf(one),
      file,
      outside: one.outside === true,
      first: from,
      last: from,
      hashes: new Set<string>(),
    };
    if (track.last.hash !== from.hash) between ??= track.path;
    track.hashes.add(from.hash).add(to.hash);
    track.last = to;
    tracks.set(file, track);
  }
  const outside = [...tracks.values()].find(
    (one) => !one.outside && !landsInWorkspace(workspaceRoot, one.file),
  );
  if (outside !== undefined) return leave(outside.path, NOT_IN_WORKSPACE);

  const files = [...tracks.values()].map((track) => {
    const now = readNow(track.file, true);
    return { ...track, now, hash: hashOf(now) };
  });
  const todo = files.filter((one) => one.hash !== one.last.hash);
  // A file that was there after Omega and is not now: deleted since. That is as wanted only when nothing is left to do.
  const gone = files.filter((one) => one.hash === NO_FILE && one.first.hash !== NO_FILE);
  const isGone = todo.length > 0 && gone.length > 0;
  const since = (isGone ? gone[0] : files.find((one) => !one.hashes.has(one.hash)))?.path;
  const doubt = command === "undo" ? edits.find((edit) => edit.doubt !== undefined) : undefined;
  const changed = since ?? between ?? (doubt === undefined ? undefined : nameOf(doubt));
  if (changed !== undefined && !force) {
    const why = isGone
      ? DELETED_SINCE
      : since !== undefined
        ? CHANGED_SINCE
        : between !== undefined
          ? CHANGED_BETWEEN
          : doubt!.doubt!;
    return leave(changed, why, true, true, isGone);
  }

  const copies: string[] = [];
  try {
    if (changed !== undefined && !dryRun)
      for (const one of todo)
        if (one.now.kind !== "none") copies.push(keepCopy(workspaceRoot, one.file, one.outside));
  } catch (error) {
    return leave(changed!, (error as Error).message);
  }
  // Write first, remove then: a move that stops halfway has lost nothing.
  const ordered = [
    ...todo.filter((one) => one.last.bytes !== null),
    ...todo.filter((one) => one.last.bytes === null),
  ];
  const touched: typeof ordered = [];
  try {
    for (const one of dryRun ? [] : ordered) {
      touched.push(one);
      if (one.outside) putOutside(one.file, one.last, one.hash);
      else put(one.file, one.last, one.now.kind === "none" || one.first.mode !== one.last.mode);
    }
  } catch (error) {
    for (const one of touched) {
      try {
        if (one.outside) continue; // written whole or not at all
        if (one.now.kind === "none") rmSync(one.file, { force: true });
        else if (one.now.kind === "file") put(one.file, one.now, true);
      } catch {
        // The error below names the file; its content is still held, so the command can be sent again.
      }
    }
    return leave(
      touched.at(-1)!.path,
      `it could not be read or written: ${(error as Error).message}`,
    );
  }
  if (command === "undo" && !dryRun)
    for (const edit of edits)
      deletedBefore.set(
        edit,
        gone.map((one) => one.path),
      );
  const kinds = kindsOf(
    ordered.map((one) => (command === "undo" ? [one.last, one.first] : [one.first, one.last])),
  );
  const removed = ordered.filter((one) => one.last.bytes === null);
  const places = edits.flatMap((edit) =>
    edit.also === undefined ? [] : [fileOf(workspaceRoot, command === "undo" ? edit.also : edit)],
  );
  return {
    written: ordered.filter((one) => one.last.bytes !== null).map((one) => one.path),
    removed: removed.map((one) => one.path),
    leftByMove:
      kinds.moved > 0
        ? removed.filter((one) => places.includes(one.file)).map((one) => one.path)
        : [],
    already: todo.length === 0 ? files.map((one) => one.path) : [],
    copies,
    kinds,
  };
}

/** `files`: each as it was before the answer and as the answer left it. Files that a move ties together are one group. */
function kindsOf(files: readonly (readonly Content[])[]): EditStep["kinds"] {
  const [was, is] = [0, 1].map((side) => files.filter((one) => one[side]!.bytes !== null).length);
  const both = files.filter(([before, after]) => before!.bytes !== null && after!.bytes !== null);
  const moved = Math.min(was! - both.length, is! - both.length);
  return {
    changed: both.length,
    new: is! - both.length - moved,
    deleted: was! - both.length - moved,
    moved,
  };
}

function put(file: string, content: Pick<Content, "bytes" | "mode">, setMode: boolean): void {
  if (content.bytes === null) return rmSync(file, { force: true });
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content.bytes);
  if (setMode && content.mode !== undefined) chmodSync(file, content.mode);
}

/** The same for a file outside the open folder: only through its own folder, and only over what was looked at. */
function putOutside(file: string, content: Pick<Content, "bytes" | "mode">, seen: string): void {
  changePinned(file, (now) => {
    if ((now === undefined ? NO_FILE : sha256(now.bytes)) !== seen)
      throw new NotChanged("it changed just now");
    if (content.bytes === null) return null;
    const bytes = typeof content.bytes === "string" ? Buffer.from(content.bytes) : content.bytes;
    return { bytes, ...(content.mode === undefined ? {} : { mode: content.mode }) };
  });
}

const sha256 = (content: string | Uint8Array): string =>
  createHash("sha256").update(content).digest("hex");
const NO_FILE = "no file";
const hashOf = (now: FileNow): string =>
  now.kind === "file" ? sha256(now.bytes) : now.kind === "none" ? NO_FILE : now.why;

function contentOf(one: ChatEditSide, after: boolean): Content {
  const text = after ? one.after : one.before;
  const mode = after ? one.afterMode : one.beforeMode;
  const bytes = text === null ? null : ((after ? one.afterBytes : one.beforeBytes) ?? text);
  return {
    bytes,
    hash: bytes === null ? NO_FILE : sha256(bytes),
    ...(mode !== undefined ? { mode } : {}),
  };
}

const NAMES_SHOWN = 3;
const andMore = (count: number): string => (count > 0 ? ` and ${count} more` : "");
/** The first names of a list, and how many more there are. */
export const named = (paths: readonly string[]): string =>
  paths.slice(0, NAMES_SHOWN).join(", ") + andMore(paths.length - NAMES_SHOWN);

/** What the chat says about a step. `asked`: the question before it has told all but the outcome. */
export function describeEditStep(command: "undo" | "redo", step: EditStep, asked = false): string {
  const { written, already, copies } = step;
  const removed = step.removed.filter((name) => !step.leftByMove.includes(name));
  const reasons = new Map<string, string[]>();
  for (const { paths, why } of step.left) reasons.set(why, [...(reasons.get(why) ?? []), ...paths]);
  const left = [...reasons].map(([why, paths]) => `${named(paths)}: ${why}`).join("; ");
  const canForce = step.left.filter((one) => one.force);
  const hint =
    canForce.length > 0
      ? forceHint(
          command,
          canForce.some((one) => !one.gone),
          canForce.every((one) => one.outside),
        )
      : undefined;
  const again = `Run /${command} again for the message ${command === "undo" ? "before" : "after"} it`;
  const count = written.length + removed.length;
  if (count > 0) {
    // At least one name of each kind, and three in all.
    const gone = removed.slice(0, Math.max(1, NAMES_SHOWN - written.length));
    const back = written.slice(0, NAMES_SHOWN - gone.length);
    const what = [
      ...(back.length > 0
        ? [`${command === "undo" ? "restored" : "reapplied"} ${back.join(", ")}`]
        : []),
      ...(gone.length > 0 ? [`removed ${gone.join(", ")}`] : []),
    ].join("; ");
    return [
      `${command === "undo" ? "↩ undid" : "↪ redid"} ${count} file change${count === 1 ? "" : "s"}: ${what}${andMore(count - back.length - gone.length)}`,
      ...(left === ""
        ? []
        : [
            asked
              ? `left as it is: ${named(step.left.flatMap(({ paths }) => paths))}`
              : `left alone: ${left}`,
          ]),
      ...(already.length === 0 ? [] : [`already so: ${named(already)}`]),
      ...(command === "undo" ? ["/redo to reapply"] : []),
      ...(copies.length === 0 ? [] : [keptCopyNote(copies)]),
      ...(hint === undefined || asked ? [] : [hint]),
    ].join(" · ");
  }
  if (left === "")
    return `nothing to ${command} in the last message: ${named(already)} ${already.length === 1 ? "is" : "are"} already as ${command === "undo" ? "before" : "after"} it. Nothing was changed. ${again}`;
  const next = hint ?? (step.left.some((one) => one.retry) ? undefined : again);
  return `couldn't ${command} ${left}. Nothing was changed${next === undefined ? "" : `. ${next}`}`;
}
