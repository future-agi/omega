import { AsyncLocalStorage } from "node:async_hooks";
import { lstatSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ToolDefinition } from "@omega/core";
import { containedWorkspaceDir } from "./contained-workspace-dir.js";
import {
  checkManagedModePolicy,
  evaluateManagedToolPolicy,
  loadManagedSettings,
} from "./managed-settings.js";
import type { ChatPermissionMode } from "./operator-state.js";
import type { PermissionProfile } from "./permission-profiles.js";

/** Where Omega keeps the files of its own in a workspace. The gate asks about a model's write there as about any other. */
const OWN_FILES = ".omega-artifacts";
/** A page's file, as `web_fetch` names it: the hash of its content and an ending. */
const PAGE_FILE = /^\.omega-artifacts\/web-fetch\/\w[\w.-]*$/u;

/**
 * Whether Omega may keep a page that `web_fetch` or `web_fetch_many` read as a file of its own, so that the model can read
 * all of it later. Nobody is asked: the person has allowed the page itself, and the file is named after its content, so an
 * "always" on a card could never count for the next page. Where the answer is no, the page is not kept and the chat goes on:
 * in plan mode, after the person refused a team's changes, under admin settings that do not load, and where a rule of the
 * admin settings or the permission profile denies `file_write` at that path or asks about it. A run with nobody at the chat
 * keeps a page only in full access.
 */
export function mayKeepFetchedPage(input: {
  readonly path: string;
  readonly mode: ChatPermissionMode;
  readonly profile: PermissionProfile | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly changesRefused: boolean;
  readonly personIsThere: boolean;
}): boolean {
  const managed = loadManagedSettings(input.env);
  if (managed.failClosed === true || input.changesRefused) return false;
  const allows = (mode: ChatPermissionMode): boolean =>
    checkManagedModePolicy(managed.settings, mode).allowed;
  // The gate works in the default mode, or else in plan mode, where the admin settings do not allow the chosen one.
  const mode = allows(input.mode) ? input.mode : allows("default") ? "default" : "plan";
  if (mode === "plan" || (mode !== "full-access" && !input.personIsThere)) return false;
  return [managed.settings.tools, input.profile?.tools].every((policy) => {
    const { decision } = evaluateManagedToolPolicy(policy, "file_write", input.path);
    return decision !== "ask" && decision !== "deny";
  });
}

/** The folder of the agent whose web tool runs now. */
const callerFolder = new AsyncLocalStorage<string | undefined>();

/**
 * The same web tool, with its pages in the folder of the agent that calls it. A helper can work in a checkout of its own:
 * the page is written there, so the folder has to be made and kept out of git there too, or it counts as the helper's change.
 */
export function keepsPagesWithCaller(tool: ToolDefinition): ToolDefinition {
  const execute: ToolDefinition["execute"] = (input, context) =>
    callerFolder.run(context?.sandbox?.root, () => tool.execute(input, context));
  // It still runs the tool itself, so what core notes on the tool's own function holds for this one too: which calls cannot
  // work, whatever anybody answers. Without it the person is asked about them.
  for (const key of Object.getOwnPropertySymbols(tool.execute))
    Object.defineProperty(execute, key, Object.getOwnPropertyDescriptor(tool.execute, key)!);
  return { ...tool, execute };
}

/**
 * Make the folder for such a page, one real folder at a time, and keep it out of git. False, and then nothing is written,
 * when a link or a file stands in the place of a folder, or anything but a file at the page's own name: a cloned
 * repository can hold one that leads to the person's files.
 */
export function makeFetchedPageFolder(workspaceRoot: string, page: string): boolean {
  try {
    if (!PAGE_FILE.test(page)) return false;
    const root = callerFolder.getStore() ?? workspaceRoot;
    const folder = containedWorkspaceDir(root, path.posix.dirname(page).split("/"));
    if (folder === undefined) return false;
    const there = lstatSync(path.join(folder, path.posix.basename(page)), {
      throwIfNoEntry: false,
    });
    if (there !== undefined && !there.isFile()) return false;
    try {
      const add = (name: string, text: string): void =>
        writeFileSync(path.join(root, OWN_FILES, name), text, { flag: "wx", mode: 0o600 });
      add(".gitignore", "# Files Omega keeps for itself, such as pages it read.\n*\n");
      // ripgrep, and with it the model's own search, leaves out what git ignores, unless this file says otherwise.
      add(".ignore", "!*\n");
    } catch {
      // It is there already, and it can be the person's own.
    }
    return true;
  } catch {
    return false;
  }
}
