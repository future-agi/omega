import { lstatSync } from "node:fs";
import path from "node:path";
import { useCallback, useEffect, useRef, useState } from "react";
import { ownField } from "../../own-fields.js";
import { buildDirectoryTrustInventory, type DirectoryTrustInventory } from "../directory-trust-inventory.js";
import { directoryTrustPreview } from "../directory-trust-preview.js";
import type { TrustCeremonyModel } from "../directory-trust.js";
import { projectChatConfigPermissionMode } from "../config.js";
import { reviewFolder } from "../folder-review.js";
import type { FolderReview } from "../folder-things.js";
import { holdsOmegaHome, settingsAreOwn, waitsForYes, yesMayBeMarked } from "../trust-answer-kept.js";
import { CONSENT_NAME_MAX, printableName } from "../../consent-text.js";
import { levelWords } from "./bottom-rows.js";
import { AGENTS_LABEL, plainWords, SETUP_LABEL, type TrustReach } from "./components/TrustPrompt.js";

/** The list with the folder's agent files and settings too, which only the preview names. */
function withAgentsAndSettings(inventory: DirectoryTrustInventory, preview: readonly string[]): DirectoryTrustInventory {
  const named = (start: string): string[] => preview.filter((line) => line.startsWith(start)).map((line) => line.slice(start.length).trim());
  const more = [{ label: AGENTS_LABEL, items: named("workspace agent") }, { label: SETUP_LABEL, items: named("project setup") }].filter(({ items }) => items.length > 0);
  if (more.length === 0) return inventory;
  return { ...inventory, groups: [...inventory.groups, ...more.map((group) => ({ kind: "tools" as const, ...group }))], total: more.reduce((sum, { items }) => sum + items.length, inventory.total) };
}

/** `.omega/<name>` at the beginning of an item, alone or in front of what lies in that folder. */
const IN_OMEGA = /^(\.omega\/[\w.-]+)(?:\/.*)?$/su;
/**
 * The files and folders in `.omega` that this group speaks of, each by its whole name. Only what Omega itself wrote into an item counts, at its
 * own place there: the rest is text that the folder chose, and a name in it, or a part of one, takes no other file from the list.
 */
function saidBy({ kind, label, items }: DirectoryTrustInventory["groups"][number]): readonly (string | undefined)[] {
  switch (kind) {
    case "hooks":
    case "approvalSettings":
      // The file stands first, or at the end in brackets, or it could not be read (directory-trust-unread.ts).
      return items.map((item) => IN_OMEGA.exec(item.split(" ", 1)[0]!)?.[1] ?? / \((\.omega\/[\w.-]+)\)$/u.exec(item)?.[1] ?? /^Omega could not read (\.omega\/[\w.-]+)(?:\/\S*)? \(/u.exec(item)?.[1]);
    case "instructions":
      return items.map((item) => IN_OMEGA.exec(item.replace(/ setup\.projectInstructions$/u, ""))?.[1]);
    case "tools":
      return items.map((item) => (label === AGENTS_LABEL ? IN_OMEGA.exec(item)?.[1] : /^scheduled tasks \((\.omega\/[\w.-]+)\)$/u.exec(item)?.[1]));
    default:
      return [];
  }
}

/** The files that no line of the list speaks of: without an answer the loaders read some of them not at all, and a damaged one says nothing. */
function notNamed(files: readonly string[], { groups }: DirectoryTrustInventory, isLevelSaid: boolean): readonly string[] {
  const listed = groups.filter(({ items }) => items.length > 0);
  const said = new Set(listed.flatMap(saidBy));
  const isSaid: Readonly<Record<string, boolean>> = {
    ".omega/chat.config.json": isLevelSaid || listed.some(({ kind, label }) => kind === "mcpServers" || label === SETUP_LABEL),
    ".omega/models.json": listed.some(({ kind }) => kind === "models"),
  };
  const more = files.filter((file) => !said.has(file) && ownField(isSaid, file) !== true);
  return more.includes(CHAT_MEMORY) ? more.filter((file) => !BESIDE_CHAT_MEMORY.has(file)) : more;
}
/**
 * A name from the folder as the card shows it, whoever chose it: signs that steer a terminal, turn the direction of the text or are not seen
 * are written out, a long name is cut, and one that could be read as more of the sentence stands in quotes. Only for the screen.
 */
function shownFile(file: string): string {
  const name = printableName(file);
  const short = name.length > CONSENT_NAME_MAX ? `${[...name].slice(0, CONSENT_NAME_MAX - 1).join("")}\u2026` : name;
  return /^[^\s,;:"]+$/u.test(file) ? short : `"${short.replaceAll('"', "'")}"`;
}
const CHAT_MEMORY = ".omega/chat-memory.json";
/**
 * Omega's own two files beside it, which took the places of files that a person should see by name. Only these, by their whole names: the
 * folder decides what else lies there, and no name of its choice may leave the list.
 */
const BESIDE_CHAT_MEMORY: ReadonlySet<string> = new Set([`${CHAT_MEMORY}.key`, `${CHAT_MEMORY}.tombstones.json`]);

/** What the folder of an open trust card brings. */
export interface FolderBrings {
  /** `late`: it could not be read, or not in time. Then nothing marks a yes, and the card says so. */
  readonly state: "reading" | "read" | "late";
  readonly inventory?: DirectoryTrustInventory;
  /** What it starts by itself: a yes keeps exactly this list (folder-review.ts). */
  readonly review?: FolderReview;
  /** Whether "Yes" may be marked before the person chose ({@link yesMayBeMarked}). */
  readonly mayMarkYes: boolean;
  /** One line about a setting of the folder that loosens Omega's questions. */
  readonly loosens?: string;
  /** The part of it that says what the folder's own permission mode does: a yes counts only where all of it is shown. */
  readonly level?: string;
}
/** The same, and how to have it read once more. */
export interface FolderBringsNow extends FolderBrings {
  readonly readAgain: () => void;
}

const READING: FolderBrings = { state: "reading", mayMarkYes: false };
const LATE: FolderBrings = { state: "late", mayMarkYes: false };
/** Longer than this (ms) nobody waits for the list: the answers count without it. */
const READ_WITHIN_MS = 2_000;

/**
 * What the folder an open trust card decides brings (directory-trust-inventory.ts), read once per card: when the launch card mounts and each
 * time `/trust` builds a card, and again when its settings changed under the card. The read is the loaders' own discovery and read-only.
 */
export function useFolderBrings(ceremony: TrustCeremonyModel | undefined, env: NodeJS.ProcessEnv | undefined, first?: FolderRead): FolderBringsNow {
  const [read, setRead] = useState<{ readonly ceremony: TrustCeremonyModel; readonly time: number; readonly brings: FolderBrings } | undefined>(() =>
    ceremony !== undefined && !ceremony.escalation.escalated && first?.directory === ceremony.directory ? { ceremony, time: 0, brings: first.brings } : undefined,
  );
  const known = useRef(read?.ceremony);
  const [time, setTime] = useState(0);
  const readAgain = useCallback(() => setTime((before) => before + 1), []);
  useEffect(() => {
    if (ceremony === undefined || (known.current === ceremony && time === 0)) return undefined;
    let live = true;
    let isLate = false;
    const say = (brings: FolderBrings): void => {
      if (live) setRead({ ceremony, time, brings });
    };
    const timer = setTimeout(() => {
      isLate = true;
      say(LATE);
    }, READ_WITHIN_MS);
    const stop = (): void => clearTimeout(timer);
    readFolderBrings(ceremony.directory, env)
      .then((brings) => {
        stop();
        const mayMarkYes = brings.mayMarkYes && !isLate && !ceremony.escalation.escalated;
        say({ ...brings, mayMarkYes, state: isLate ? "late" : "read" });
      })
      .catch(() => {
        stop();
        say(LATE);
      });
    return () => {
      live = false;
      stop();
    };
  }, [ceremony, env, time]);
  return { ...(read !== undefined && read.ceremony === ceremony && read.time === time ? read.brings : READING), readAgain };
}

/** What a folder that is trusted alone brings, read by the loaders' own discovery. */
async function readFolderBrings(directory: string, env: NodeJS.ProcessEnv | undefined): Promise<FolderBrings> {
  const place = { workspaceRoot: directory, ...(env !== undefined ? { env } : {}) };
  const listed = await buildDirectoryTrustInventory(place);
  const review = reviewFolder(place);
  const isOwn = settingsAreOwn(directory); // the date of the setup is Omega's own mark
  const inventory = withAgentsAndSettings(listed, directoryTrustPreview(directory, env).filter((line) => !isOwn || !line.startsWith("project setup")));
  const level = projectChatConfigPermissionMode(directory);
  const waits: ReturnType<typeof waitsForYes> = holdsOmegaHome(directory, env) ? { named: [] } : waitsForYes(directory, env);
  const more = notNamed(waits.named, inventory, level !== undefined);
  const says = [
    ...(level !== undefined ? [`But this project sets by itself that Omega ${levelWords(level)}.`] : []),
    ...(more.length > 0 ? [`It has more that Omega uses after a yes: ${more.slice(0, 3).map(shownFile).join(", ")}${more.length > 3 ? ` and ${more.length - 3} more` : ""}.`] : []),
    ...(waits.memory === undefined ? [] : [waits.memory]),
  ];
  return {
    state: "read",
    inventory,
    review,
    mayMarkYes: yesMayBeMarked(directory, inventory, env),
    ...(says.length > 0 ? { loosens: says.join(" ") } : {}),
    ...(level !== undefined ? { level: says[0]! } : {}),
  };
}

/** What was read behind the first screen, for the question there and for the chat that takes its place. */
export interface FolderRead {
  readonly directory: string;
  readonly brings: FolderBrings;
  /** What the question says between the path and the answers, a row each. Undefined where the whole question has more to say. */
  readonly words?: readonly string[];
}

export async function readFolder(directory: string, env: NodeJS.ProcessEnv): Promise<FolderRead> {
  const brings = await readFolderBrings(directory, env);
  const reach = await (reachHere ??= readTrustReach(directory));
  const words = isPartOfProject(directory) ? undefined : plainWords(reach, brings);
  return { directory, brings, ...(words !== undefined ? { words } : {}) };
}

/** Whether only a folder above this one is a git project: then a yes covers more than this folder, and the whole question says so. */
function isPartOfProject(directory: string): boolean {
  for (let at = directory; ; at = path.dirname(at)) {
    if (lstatSync(path.join(at, ".git"), { throwIfNoEntry: false }) !== undefined) return at !== directory;
    if (path.dirname(at) === at) return false;
  }
}

/** Read once: on Linux the answer takes one short probe. */
let reachHere: Promise<TrustReach> | undefined;
/** The same once it is there: a question that opens later has it from its first picture on. */
let reachRead: TrustReach | undefined;

/** What a program that a folder starts can reach on this computer, by the same report as the permission gate. When it cannot be read: the most. */
async function readTrustReach(directory: string): Promise<TrustReach> {
  reachRead = await askTrustReach(directory);
  return reachRead;
}

async function askTrustReach(directory: string): Promise<TrustReach> {
  try {
    const [{ chatOwnShell, prepareChatShell }, { confinementReportUnconfined }] = await Promise.all([import("../sandbox-policy.js"), import("../shell-confinement-posture.js")]);
    await prepareChatShell(directory);
    const report = chatOwnShell(directory, { tools: [], hardIsolationProven: false }).confinement?.();
    if (report === undefined) return "free";
    return confinementReportUnconfined(report) ? "asks" : report.shell.writeConfinement === "enforced" ? "held" : "free";
  } catch {
    return "free";
  }
}

/** {@link readTrustReach} for the open card; `unread` until it is known. */
export function useTrustReach(ceremony: TrustCeremonyModel | undefined): TrustReach | "unread" {
  const [reach, setReach] = useState<TrustReach | "unread">(reachRead ?? "unread");
  const directory = ceremony?.directory;
  useEffect(() => {
    if (directory === undefined) return undefined;
    let live = true;
    void (reachHere ??= readTrustReach(directory)).then((read) => {
      if (live) setReach(read);
    });
    return () => {
      live = false;
    };
  }, [directory]);
  return reach;
}
