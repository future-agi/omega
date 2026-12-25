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
  NOT_IN_WORKSPACE,
  forceHint,
  keepCopy,
  keptCopyNote,
  landsInWorkspace,
} from "./edit-undo-copy.js";
import type { ChatEditDelta, ChatEditSide } from "./types.js";

/** Files left alone together, and why. `retry`: it can work later. `force`: it can work with --force. */
export interface LeftFiles {
  readonly paths: readonly string[];
  readonly why: string;
  readonly retry: boolean;
  readonly force: boolean;
}

export interface EditStep {
  readonly written: readonly string[];
  readonly removed: readonly string[];
  /** Files that were already as this step wanted them. */
  readonly already: readonly string[];
  readonly left: readonly LeftFiles[];
  /** The copies `force` kept. */
  readonly copies: readonly string[];
}

/**
 * Takes back the last change, or with `wholeReply` all changes of the last answer that has any; for /redo, brings them
 * back. Undefined when there is none. All changes of one answer to one file go together or not at all.
 */
export function stepEditHistory(
  command: "undo" | "redo",
  history: Pick<ChatEditHistory, "undoStack" | "redoStack">,
  options: {
    readonly workspaceRoot: string;
    readonly wholeReply: boolean;
    readonly force: boolean;
  },
): EditStep | undefined {
  const [source, target] =
    command === "undo"
      ? [history.undoStack, history.redoStack]
      : [history.redoStack, history.undoStack];
  const reply = source.at(-1)?.reply;
  if (source.length === 0) return undefined;
  let count = 1;
  while (options.wholeReply && reply !== undefined && source.at(-1 - count)?.reply === reply)
    count += 1;
  const edits = source.splice(-count).reverse();

  const step = { written: [], removed: [], already: [], left: [], copies: [] } as {
    [Key in keyof EditStep]: EditStep[Key][number][];
  };
  const done = new Set<ChatEditDelta>();
  const later = new Set<ChatEditDelta>();
  for (const group of groupsOfOneFile(edits, options.workspaceRoot)) {
    const outcome = stepGroup(command, group, options.workspaceRoot, options.force);
    if ("left" in outcome) {
      step.left.push(outcome.left);
      if (outcome.left.retry) for (const edit of group) later.add(edit);
      continue;
    }
    for (const edit of group) done.add(edit);
    step.written.push(...outcome.written);
    step.removed.push(...outcome.removed);
    step.already.push(...outcome.already);
    step.copies.push(...outcome.copies);
  }
  target.push(...edits.filter((edit) => done.has(edit)));
  source.push(...edits.filter((edit) => later.has(edit)).reverse());
  return step;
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
  readonly first: Content;
  readonly hashes: Set<string>;
  last: Content;
}

type GroupOutcome = { readonly left: LeftFiles } | Omit<EditStep, "left">;

function stepGroup(
  command: "undo" | "redo",
  edits: readonly ChatEditDelta[],
  workspaceRoot: string,
  force: boolean,
): GroupOutcome {
  const nameOf = (one: ChatEditSide): string => shownName(workspaceRoot, one);
  const paths = [...new Set(edits.flatMap(sidesOf).map(nameOf))];
  const leave = (at: string, why: string, retry = true, canForce = false): GroupOutcome => ({
    left: {
      paths,
      why: paths.length === 1 ? why : `${at}: ${why}`,
      retry,
      force: canForce && !force,
    },
  });
  const lost = edits.find((edit) => edit.cannotUndo !== undefined);
  if (lost !== undefined) return leave(nameOf(lost), lost.cannotUndo!, false);

  // Go through the changes in memory first. Nothing is written when one of them does not fit.
  const tracks = new Map<string, Track>();
  let between: string | undefined;
  for (const one of edits.flatMap(sidesOf)) {
    const [from, to] = [contentOf(one, command === "undo"), contentOf(one, command !== "undo")];
    const file = fileOf(workspaceRoot, one);
    const track = tracks.get(file) ?? {
      path: nameOf(one),
      file,
      first: from,
      last: from,
      hashes: new Set<string>(),
    };
    if (track.last.hash !== from.hash) between ??= track.path;
    track.hashes.add(from.hash).add(to.hash);
    track.last = to;
    tracks.set(file, track);
  }
  const outside = [...tracks.values()].find((one) => !landsInWorkspace(workspaceRoot, one.file));
  if (outside !== undefined) return leave(outside.path, NOT_IN_WORKSPACE);

  const files = [...tracks.values()].map((track) => {
    const now = readNow(track.file, true);
    return { ...track, now, hash: hashOf(now) };
  });
  const since = files.find((one) => !one.hashes.has(one.hash))?.path;
  const doubt = command === "undo" ? edits.find((edit) => edit.doubt !== undefined) : undefined;
  const changed = since ?? between ?? (doubt === undefined ? undefined : nameOf(doubt));
  if (changed !== undefined && !force) {
    const why =
      since !== undefined ? CHANGED_SINCE : between !== undefined ? CHANGED_BETWEEN : doubt!.doubt!;
    return leave(changed, why, true, true);
  }

  const todo = files.filter((one) => one.hash !== one.last.hash);
  const copies: string[] = [];
  try {
    if (changed !== undefined)
      for (const one of todo)
        if (one.now.kind !== "none") copies.push(keepCopy(workspaceRoot, one.file));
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
    for (const one of ordered) {
      touched.push(one);
      put(one.file, one.last, one.now.kind === "none" || one.first.mode !== one.last.mode);
    }
  } catch (error) {
    for (const one of touched) {
      try {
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
  return {
    written: ordered.filter((one) => one.last.bytes !== null).map((one) => one.path),
    removed: ordered.filter((one) => one.last.bytes === null).map((one) => one.path),
    already: todo.length === 0 ? files.map((one) => one.path) : [],
    copies,
  };
}

function put(file: string, content: Pick<Content, "bytes" | "mode">, setMode: boolean): void {
  if (content.bytes === null) return rmSync(file, { force: true });
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content.bytes);
  if (setMode && content.mode !== undefined) chmodSync(file, content.mode);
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

const NAMES_SHOWN = 4;
const named = (paths: readonly string[]): string =>
  paths.slice(0, NAMES_SHOWN).join(", ") +
  (paths.length > NAMES_SHOWN ? `, +${paths.length - NAMES_SHOWN} more` : "");

/** What the full-screen chat says about a step. */
export function describeEditStep(command: "undo" | "redo", step: EditStep): string {
  const { written, removed, already, copies } = step;
  const reasons = new Map<string, string[]>();
  for (const { paths, why } of step.left) reasons.set(why, [...(reasons.get(why) ?? []), ...paths]);
  const left = [...reasons].map(([why, paths]) => `${named(paths)}: ${why}`).join("; ");
  const hint = step.left.some((one) => one.force) ? forceHint(command) : undefined;
  const again = `Run /${command} again for the turn ${command === "undo" ? "before" : "after"} it`;
  const count = written.length + removed.length;
  if (count > 0) {
    const what = [
      ...(written.length > 0
        ? [`${command === "undo" ? "restored" : "reapplied"} ${named(written)}`]
        : []),
      ...(removed.length > 0 ? [`removed ${named(removed)}`] : []),
    ].join("; ");
    return [
      `${command === "undo" ? "↩ undid" : "↪ redid"} ${count} file change${count === 1 ? "" : "s"}: ${what}`,
      ...(left === "" ? [] : [`left alone: ${left}`]),
      ...(already.length === 0 ? [] : [`already so: ${named(already)}`]),
      ...(command === "undo" ? ["/redo to reapply"] : []),
      ...(copies.length === 0 ? [] : [keptCopyNote(copies)]),
      ...(hint === undefined ? [] : [hint]),
    ].join(" · ");
  }
  if (left === "")
    return `nothing to ${command} in the last turn: ${named(already)} ${already.length === 1 ? "is" : "are"} already as ${command === "undo" ? "before" : "after"} it. Nothing was changed. ${again}`;
  const next = hint ?? (step.left.some((one) => one.retry) ? undefined : again);
  return `couldn't ${command} ${left}. Nothing was changed${next === undefined ? "" : `. ${next}`}`;
}
