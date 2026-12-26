import { useEffect, useState } from "react";
import { ownField } from "../../own-fields.js";
import { buildDirectoryTrustInventory, type DirectoryTrustInventory } from "../directory-trust-inventory.js";
import { directoryTrustPreview } from "../directory-trust-preview.js";
import type { TrustCeremonyModel } from "../directory-trust.js";
import { projectChatConfigPermissionMode } from "../config.js";
import { reviewFolder } from "../folder-review.js";
import type { FolderReview } from "../folder-things.js";
import { holdsOmegaHome, settingsAreOwn, usedAfterYes, yesMayBeMarked } from "../trust-answer-kept.js";
import { levelWords } from "./bottom-rows.js";
import { AGENTS_LABEL, SETUP_LABEL, type TrustReach } from "./components/TrustPrompt.js";

/** The list with the folder's agent files and settings too, which only the preview names. */
function withAgentsAndSettings(inventory: DirectoryTrustInventory, preview: readonly string[]): DirectoryTrustInventory {
  const named = (start: string): string[] => preview.filter((line) => line.startsWith(start)).map((line) => line.slice(start.length).trim());
  const more = [{ label: AGENTS_LABEL, items: named("workspace agent") }, { label: SETUP_LABEL, items: named("project setup") }].filter(({ items }) => items.length > 0);
  if (more.length === 0) return inventory;
  return { ...inventory, groups: [...inventory.groups, ...more.map((group) => ({ kind: "tools" as const, ...group }))], total: more.reduce((sum, { items }) => sum + items.length, inventory.total) };
}

/** The files that no line of the list speaks of: without an answer the loaders read some of them not at all, and a damaged one says nothing. */
function notNamed(files: readonly string[], { groups }: DirectoryTrustInventory, isLevelSaid: boolean): readonly string[] {
  const listed = groups.filter(({ items }) => items.length > 0);
  const said = listed.flatMap(({ items }) => items).join("\n");
  const isSaid: Readonly<Record<string, boolean>> = {
    ".omega/chat.config.json": isLevelSaid || listed.some(({ kind, label }) => kind === "mcpServers" || label === SETUP_LABEL),
    ".omega/models.json": listed.some(({ kind }) => kind === "models"),
  };
  return files.filter((file) => !said.includes(file) && ownField(isSaid, file) !== true);
}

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
}

const READING: FolderBrings = { state: "reading", mayMarkYes: false };
const LATE: FolderBrings = { state: "late", mayMarkYes: false };
/** Longer than this (ms) nobody waits for the list: the answers count without it. */
const READ_WITHIN_MS = 2_000;

/**
 * What the folder an open trust card decides brings (directory-trust-inventory.ts), read once per card: when the launch card mounts and each
 * time `/trust` builds a card. The read is the loaders' own discovery and read-only.
 */
export function useFolderBrings(ceremony: TrustCeremonyModel | undefined, env: NodeJS.ProcessEnv | undefined): FolderBrings {
  const [read, setRead] = useState<{ readonly ceremony: TrustCeremonyModel; readonly brings: FolderBrings } | undefined>(undefined);
  useEffect(() => {
    if (ceremony === undefined) return undefined;
    let live = true;
    let isLate = false;
    const say = (brings: FolderBrings): void => {
      if (live) setRead({ ceremony, brings });
    };
    const timer = setTimeout(() => {
      isLate = true;
      say(LATE);
    }, READ_WITHIN_MS);
    const stop = (): void => clearTimeout(timer);
    buildDirectoryTrustInventory({ workspaceRoot: ceremony.directory, ...(env !== undefined ? { env } : {}) })
      .then((listed) => {
        stop();
        const review = reviewFolder({ workspaceRoot: ceremony.directory, ...(env !== undefined ? { env } : {}) });
        const isOwn = settingsAreOwn(ceremony.directory); // the date of the setup is Omega's own mark
        const inventory = withAgentsAndSettings(listed, directoryTrustPreview(ceremony.directory, env).filter((line) => !isOwn || !line.startsWith("project setup")));
        const level = projectChatConfigPermissionMode(ceremony.directory);
        const more = holdsOmegaHome(ceremony.directory, env) ? [] : notNamed(usedAfterYes(ceremony.directory, env), inventory, level !== undefined);
        const says = [
          ...(level !== undefined ? [`But this project sets by itself that Omega ${levelWords(level)}.`] : []),
          ...(more.length > 0 ? [`It has more that Omega uses after a yes: ${more.slice(0, 3).join(", ")}${more.length > 3 ? ` and ${more.length - 3} more` : ""}.`] : []),
        ];
        say({
          state: isLate ? "late" : "read",
          inventory,
          review,
          mayMarkYes: !isLate && !ceremony.escalation.escalated && yesMayBeMarked(ceremony.directory, inventory, env),
          ...(says.length > 0 ? { loosens: says.join(" ") } : {}),
        });
      })
      .catch(() => {
        stop();
        say(LATE);
      });
    return () => {
      live = false;
      stop();
    };
  }, [ceremony, env]);
  return read !== undefined && read.ceremony === ceremony ? read.brings : READING;
}

/** Read once: on Linux the answer takes one short probe. */
let reachHere: Promise<TrustReach> | undefined;

/** What a program that a folder starts can reach on this computer, by the same report as the permission gate. When it cannot be read: the most. */
async function readTrustReach(directory: string): Promise<TrustReach> {
  try {
    const [{ chatOwnShell }, { confinementReportUnconfined }] = await Promise.all([import("../sandbox-policy.js"), import("../shell-confinement-posture.js")]);
    const report = chatOwnShell(directory, { tools: [], hardIsolationProven: false }).confinement?.();
    if (report === undefined) return "free";
    return confinementReportUnconfined(report) ? "asks" : report.shell.writeConfinement === "enforced" ? "held" : "free";
  } catch {
    return "free";
  }
}

/** {@link readTrustReach} for the open card; `unread` until it is known. */
export function useTrustReach(ceremony: TrustCeremonyModel | undefined): TrustReach | "unread" {
  const [reach, setReach] = useState<TrustReach | "unread">("unread");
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
