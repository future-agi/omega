/**
 * What a person has set in a chat goes along when `/cd` starts the chat again in another folder. Most of it is said by the
 * start flags the next chat gets; the rest is handed over in carried-settings.ts. Nothing the person took away comes back,
 * and the new folder and the company can only make it stricter.
 */
import path from "node:path";
import { ownField } from "../own-fields.js";
import type { CarriedSettings } from "./carried-settings.js";
import {
  CHAT_CONTRACT_VERIFIER_ENV,
  CHAT_CONTRACT_VERIFIER_FLAG,
} from "./headless-contract-verifier.js";
import { liveSessionMessagingEnabled } from "./live-sessions.js";
import {
  FULL_ACCESS_LAUNCH_FLAGS,
  launchRequestsFullAccess,
  type ChatBrowserAutonomy,
  type ChatPermissionMode,
} from "./operator-state.js";
import { CHAT_VERIFY_TREE_FLAG } from "./verify-tree.js";

/** What is set in the chat now. */
export interface ChatSettingsNow {
  readonly mode: ChatPermissionMode;
  /** The mode the chat was started with, whatever said it. */
  readonly launchMode: ChatPermissionMode;
  readonly browser: ChatBrowserAutonomy;
  /** The name of the permission profile in use. */
  readonly profile?: string | undefined;
  /** Whether managed settings chose that profile: no start flag names one, and nobody chose another one in the chat. */
  readonly companyProfile?: boolean;
  /** The effort, when a flag or `/effort` set it. */
  readonly effort?: string | undefined;
  /** How edits are checked, when a flag or `/verify` said it. */
  readonly verify?: string | undefined;
  /** Whether a turn may go to a team by itself; undefined where the chat has no such setting. */
  readonly teams?: boolean | undefined;
  /** US dollars the hard spend cap has counted; undefined without a cap. */
  readonly spentUsd?: number | undefined;
  /** Whether the person allowed commands or added folders for this chat only. */
  readonly grants?: boolean;
}

/** What the folder the chat moves to says about the permission mode. */
export interface ModeRulesThere {
  readonly folder: string;
  /** The mode that the folder's own settings name. */
  readonly folderMode?: ChatPermissionMode | undefined;
  /** The mode that all settings together give a start there. */
  readonly startMode?: ChatPermissionMode | undefined;
  /** Whether the company's rules allow a mode. */
  readonly allowed: (mode: ChatPermissionMode) => boolean;
}

export interface SettingsForNextChat {
  readonly carried: CarriedSettings;
  /** Whether a full-access flag of the start stays. */
  readonly fullAccess: boolean;
  /** One line for each thing that is not as it was. */
  readonly notes: readonly string[];
}

/** From the strictest to the loosest. */
const MODES: readonly ChatPermissionMode[] = ["plan", "default", "auto-edit", "full-access"];

/**
 * The settings of the next chat: the ones of this chat, or stricter ones that the new folder or the company asks for. Full
 * access stays only when the chat was started with it and still has it: turned on inside the chat, it ends with the chat.
 */
export function settingsForNextChat(
  now: ChatSettingsNow,
  launchArgs: readonly string[],
  there: ModeRulesThere,
): SettingsForNextChat {
  const notes: string[] = [];
  let { mode } = now;
  const looser = (one: ChatPermissionMode, other: ChatPermissionMode): boolean =>
    MODES.indexOf(one) > MODES.indexOf(other);
  const flagged = launchRequestsFullAccess(launchArgs);
  if (
    mode === "full-access" &&
    (now.launchMode !== mode || (!flagged && there.startMode !== mode))
  ) {
    const why =
      now.launchMode === mode
        ? "came from settings that do not count there"
        : "was turned on inside the chat";
    mode = "default";
    notes.push(
      `Full access ${why}, so it ended with the move: the chat asks before risky actions. /mode full-access turns it on again.`,
    );
  }
  if (there.folderMode !== undefined && looser(mode, there.folderMode)) {
    notes.push(
      `The settings of ${there.folder} name the permission mode ${there.folderMode}, so the chat is in it now, not in ${mode}.`,
    );
    mode = there.folderMode;
  }
  if (!there.allowed(mode)) {
    const stricter = [...MODES].reverse().find((each) => looser(mode, each) && there.allowed(each));
    if (stricter !== undefined) {
      notes.push(
        `Your organization's rules do not allow the permission mode ${mode}, so the chat is in ${stricter} now.`,
      );
      mode = stricter;
    }
  }
  if (ownField(now, "grants") === true)
    notes.push(
      "What you allowed for this chat only, and folders you added to it, did not come along.",
    );
  return {
    carried: {
      // Full access is set again by the flag, or by the person's own settings, and by nothing else.
      ...(mode === "full-access" ? {} : { mode }),
      ...(now.spentUsd !== undefined ? { spentUsd: now.spentUsd } : {}),
    },
    fullAccess: mode === "full-access" && flagged,
    notes,
  };
}

/** Start flags that name a file or folder, and are read from the workspace of the chat. */
const FILES_OF_THE_WORKSPACE: ReadonlySet<string> = new Set([
  "--memory-store",
  "--session-store",
  "--plugin-dir",
  "--forged-tool-store",
  "--output-schema",
]);
/** The same for flags that are read from the folder the process runs in. */
const FILES_OF_THE_PROCESS: ReadonlySet<string> = new Set([
  "--atif-path",
  "--brain-dir",
  "--context-store",
  "--context-repair-policy-record-store",
]);

/** The value of the flag at `index`, and where it ends: joined to it (`--flag=value`), or the word after it. */
function flagAt(
  args: readonly string[],
  index: number,
): {
  readonly flag: string;
  readonly joined: boolean;
  readonly value?: string;
  readonly last: number;
} {
  const arg = args[index]!;
  const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
  if (equals > 0)
    return { flag: arg.slice(0, equals), joined: true, value: arg.slice(equals + 1), last: index };
  const next = args[index + 1];
  return next !== undefined && !next.startsWith("--")
    ? { flag: arg, joined: false, value: next, last: index + 1 }
    : { flag: arg, joined: false, last: index };
}

/** The start flags with every file and folder written out in full, so that they mean the same ones in another folder. */
export function argsWithFullPaths(
  args: readonly string[],
  here: { readonly workspace: string; readonly cwd: string },
): string[] {
  const out: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const { flag, joined, value, last } = flagAt(args, index);
    const from = FILES_OF_THE_WORKSPACE.has(flag)
      ? here.workspace
      : FILES_OF_THE_PROCESS.has(flag)
        ? here.cwd
        : undefined;
    if (from === undefined || value === undefined || value.trim().length === 0) {
      out.push(args[index]!);
      continue;
    }
    const file = path.resolve(from, value.trim());
    out.push(...(joined ? [`${flag}=${file}`] : [flag, file]));
    index = last;
  }
  return out;
}

/**
 * The start flags of the next chat: what the person changed since the start takes the place of its flag, and the flags that a
 * chat keeps only in its environment (chat-command.ts takes them out of its arguments) are there again. A permission profile
 * that managed settings chose is not named: they choose it again, and its rules stay theirs.
 */
export function argsWithSettings(
  args: readonly string[],
  now: Pick<
    ChatSettingsNow,
    "browser" | "profile" | "companyProfile" | "effort" | "verify" | "teams"
  >,
  fullAccess: boolean,
  env: NodeJS.ProcessEnv,
): string[] {
  const out: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const { flag, last } = flagAt(args, index);
    if (
      flag === "--browser-approve" ||
      (now.teams !== undefined && (flag === "--society-auto" || flag === "--no-society-auto")) ||
      (!fullAccess && FULL_ACCESS_LAUNCH_FLAGS.includes(flag))
    )
      continue;
    if (
      (flag === "--permission-profile" && now.profile !== undefined) ||
      ((flag === "--effort" || flag === "--reasoning-effort") && now.effort !== undefined)
    )
      index = last;
    else out.push(args[index]!);
  }
  const contract = env[CHAT_CONTRACT_VERIFIER_ENV];
  return [
    ...out,
    ...(now.browser === "approve" ? ["--browser-approve"] : []),
    ...(now.teams === undefined ? [] : [now.teams ? "--society-auto" : "--no-society-auto"]),
    ...(now.profile !== undefined && now.companyProfile !== true
      ? ["--permission-profile", now.profile]
      : []),
    ...(now.effort !== undefined ? ["--effort", now.effort] : []),
    ...(now.verify !== undefined ? [`${CHAT_VERIFY_TREE_FLAG}=${now.verify}`] : []),
    // The words the flag takes. Any other came from the shell's own environment, which goes along by itself.
    ...(contract === "on" || contract === "off"
      ? [`${CHAT_CONTRACT_VERIFIER_FLAG}=${contract}`]
      : []),
    ...(liveSessionMessagingEnabled(env) ? ["--session-messaging"] : []),
  ];
}
