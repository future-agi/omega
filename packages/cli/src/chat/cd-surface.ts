/**
 * item 3: `/cd <dir>` moves this chat to another folder and keeps its history.
 *
 * 1. The target must be an existing folder other than the current one.
 * 2. Directory trust is asked for the target, as a launch there would ask. A folder already saved as trusted
 *    is not asked again. If trust is declined (or nobody can answer), the chat stays where it is and
 *    nothing is written. The same holds when the provider this chat runs on cannot be used there (cd-provider.ts),
 *    and that provider connecting to another address there than here needs a yes of its own.
 * 3. The conversation so far is saved, then carried into the target folder's session store as a session
 *    of that folder (its `movedFrom` says where it came from).
 * 4. The chat relaunches in the target on the carried session (chat-relaunch.ts): `--workspace` and
 *    `--worktree` from the original launch are replaced, and `--backend` and `--model` when `/model` changed the
 *    backend since; every other launch flag is kept. The profile of a project does not go along (cd-profile.ts), and the
 *    provider goes along into another profile only when it starts there; otherwise that profile's own one is used. What
 *    the person set in the chat goes along (cd-settings.ts).
 */
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { AgentSpec, DurableRunStore, JsonValue, Message } from "@omega/core";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { resolveChatUserId, resolveProjectId } from "./agent-runtime.js";
import { cdProfile, startsThere } from "./cd-profile.js";
import { checkCdProvider, routeToCarry, type CdRoute } from "./cd-provider.js";
import { argsWithFullPaths, argsWithSettings, settingsForNextChat, type ChatSettingsNow } from "./cd-settings.js"; import { requestChatRelaunch } from "./chat-relaunch.js"; import { keptBackendOf } from "./kept-backend.js";
import { confirmProjectProviders, projectProviderEntries, projectProviderLine, type ProjectProviderEntry } from "../connect/project-provider-boundary.js"; import { printableText } from "./directory-trust-inventory.js";
import { describeTrustPersistFailure, directoryTrustAllowsRelaxations, recordDirectoryTrustDecision, resolveGitRoot } from "./directory-trust.js";
import { CHAT_TUI_TURN_QUEUE_METADATA_KEY, createForkedSession, openChatSessionStore, updateSessionMetadata } from "./session-controls.js";
import { confirmAddressed, withControlPrompt } from "./terminal-io.js";
import type { ChatUsageAccounting } from "./session-controls.js"; import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

export const CD_COMMAND_ERROR_PROTOCOL = "omega-chat-command-error/v0";

/** Launch flags `/cd` replaces on relaunch; each takes a value. */
const CD_REPLACED_VALUE_FLAGS = ["--workspace", "--worktree", "--from", "--branch", "--session", "--trust-directory"] as const;

export interface CdSlashCommandInput {
  readonly io: ChatCommandIo;
  /** The session's control-prompt channel (its `confirm` is the approval card in the full-screen chat). */
  readonly promptIo: ChatCommandIo;
  readonly json: boolean;
  readonly isTty: boolean;
  /** The full-screen chat owns the keyboard: no line prompt there. */
  readonly inputLayer?: string;
  readonly workspaceRoot: string;
  /** The arguments this chat was launched with (without `chat`). */
  readonly launchArgs: readonly string[];
  /** Absent, or undefined: the launch arguments still name what this chat runs on. */
  readonly getRoute?: () => CdRoute | undefined;
  /** What is set in the chat now: it goes along. */
  readonly getSettings?: () => ChatSettingsNow;
  /** The tokens and money this chat has counted (`/cost`, `--token-budget`, `--cost-budget-usd`): the saved chat there goes on from them. */
  readonly getUsage?: () => ChatUsageAccounting | undefined;
  readonly getSessionId: () => string;
  readonly getHistory: () => readonly Message[];
  readonly getAgentSpec: () => AgentSpec;
  /** Save the current transcript before leaving (best effort: the history is carried from memory either way). */
  readonly persistCurrent: () => Promise<unknown>;
  /** The messages that still wait: hands them to `save`, and lets go of them here only when that worked. */
  readonly handOverWaiting?: (save: (state: object) => Promise<void>) => Promise<number>;
  /** Keeps with the chat that was carried where this one runs, when that is no provider: the start there does not take it to one by itself. */
  readonly keepRouteIn?: (store: DurableRunStore, recordId: string, env: NodeJS.ProcessEnv) => Promise<void>;
  /** Ends the running commands and waits for their end: this process stands still behind the new chat, and so would they. */
  readonly endCommands?: () => Promise<void>;
  readonly env?: NodeJS.ProcessEnv;
  readonly getSignal?: () => AbortSignal | undefined;
}

/**
 * The `omega chat` arguments for the relaunch in `target` on `sessionId`. `route` takes the place of the launch's
 * `--backend` and `--model`, which the person has left with `/model`; `"none"` leaves the choice to the start there.
 * Exported for tests.
 */
export function cdRelaunchArgs(launchArgs: readonly string[], target: string, sessionId: string, route?: CdRoute | "none"): string[] {
  const replaced: readonly string[] = route === undefined ? CD_REPLACED_VALUE_FLAGS : [...CD_REPLACED_VALUE_FLAGS, "--backend", "--model"];
  const out: string[] = [];
  for (let index = 0; index < launchArgs.length; index += 1) {
    const arg = launchArgs[index]!;
    const flag = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (replaced.includes(flag)) {
      if (!arg.includes("=") && launchArgs[index + 1] !== undefined && !launchArgs[index + 1]!.startsWith("--")) index += 1;
      continue;
    }
    if (flag === "--continue") continue; // a switch: its title is only ever `--continue=<title>`
    out.push(arg);
  }
  return [...out, ...(route === undefined || route === "none" ? [] : ["--backend", route.backend, "--model", route.model]), "--workspace", target, "--session", sessionId];
}

/** Resolve the `/cd` argument against the current folder (`~` is the home folder). */
export function resolveCdTarget(raw: string, workspaceRoot: string, home: string = homedir()): string {
  const expanded = raw === "~" ? home : raw.startsWith("~/") ? path.join(home, raw.slice(2)) : raw;
  return path.resolve(workspaceRoot, expanded);
}

export function createCdSlashCommand<Ctx>(input: CdSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/cd",
    summary: "move this chat to another folder — /cd <dir>; asks for trust there and keeps the history",
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      const words = line.trim().split(/\s+/u).slice(1);
      const json = input.json || words.includes("--json");
      const rawTarget = words.filter((word) => word !== "--json").join(" ").trim();
      const here = { workspace: path.resolve(input.workspaceRoot), cwd: process.cwd() };
      await runCd({ ...input, launchArgs: argsWithFullPaths(input.launchArgs, here) }, rawTarget, json);
    }
  };
}

async function runCd(input: CdSlashCommandInput, rawTarget: string, json: boolean): Promise<void> {
  const env = input.env ?? input.io.env ?? process.env;
  const current = path.resolve(input.workspaceRoot);
  const say = (receipt: Record<string, unknown>, human: string): void => {
    writeOut(input.io, json ? `${JSON.stringify({ cd: receipt })}\n` : `${outsideLines([human], input.io.stdout)}\n`);
  };
  if (rawTarget.length === 0) {
    if (json) {
      writeOut(input.io, `${JSON.stringify({ commandError: { protocol: CD_COMMAND_ERROR_PROTOCOL, input: "/cd", token: "/cd", reason: "missing-arguments", detail: "missing folder", valid: ["/cd <dir>", "/cd <dir> --json"], current } })}\n`);
    } else {
      writeOut(input.io, wrapOutside(`\n  This chat is in ${printableName(current)}.\n  Move it with /cd <dir>: Omega asks for trust there and keeps the history.\n`, terminalColumns(input.io.stdout)));
    }
    return;
  }
  const target = resolveCdTarget(rawTarget, current);
  if (!isDirectory(target)) {
    say({ moved: false, reason: "not-a-folder", target, current }, `  Not moved: ${target} is not a folder. This chat stays in ${current}.`);
    return;
  }
  if (target === current) {
    say({ moved: false, reason: "already-here", target, current }, `  This chat is already in ${current}.`);
    return;
  }

  // The provider this chat runs on, by the rules of a start in the target.
  const route = input.getRoute?.();
  const carriedRoute = routeToCarry(input.launchArgs, route, current, env);
  // The trust answer and the restart belong to the person's own profile, not to the one of the project this chat leaves.
  const { own } = cdProfile(input.io, env, target);
  const trusted = directoryTrustAllowsRelaxations({ workspaceRoot: target, env: own });
  /** The profile, the provider and what there is to say about it in the new folder, as its trust and files are now. */
  const lookThere = async () => {
    const profile = cdProfile(input.io, env, target);
    const kept = cdRelaunchArgs(input.launchArgs, target, input.getSessionId(), carriedRoute);
    const carries = !profile.changed || (await startsThere(input.io, kept, target, profile.there));
    const carried = carries ? carriedRoute : ("none" as const);
    const args = cdRelaunchArgs(input.launchArgs, target, input.getSessionId(), carried);
    return { profile, carried, provider: checkCdProvider({ args, route: carries ? route : undefined, current, target, env: profile.there, envHere: env }) };
  };
  const { provider, profile: { there } } = await lookThere();
  const stay = ({ reason, why }: { readonly reason: string; readonly why: string }): void =>
    say({ moved: false, reason, detail: why, target, current }, `  Not moved: ${why} This chat stays in ${current}.`);
  if (provider.refusal !== undefined) return stay(provider.refusal);
  let saved = true;

  // Directory trust for the target, as a launch there would ask.
  if (!trusted) {
    const providers = projectProviderEntries(target, own); // read before the question: the answer covers what it shows
    const review = reviewFolder({ workspaceRoot: target, env: own });
    const answer = await askTrust(input, target, json, providers, provider.ask?.text, review);
    if (answer !== "yes") {
      say(
        { moved: false, reason: answer === "no" ? "trust-declined" : "no-answer", target, current },
        answer === "no"
          ? `  Not moved: ${target} was not trusted. This chat stays in ${current}.`
          : `  Not moved: nobody could answer the trust question here. Trust ${target} first (omega permissions trust-directory trusted, run there), then /cd again.`
      );
      return;
    }
    try {
      const gitRoot = resolveGitRoot(target);
      recordDirectoryTrustDecision({ workspaceRoot: target, decision: "trusted", sessionId: input.getSessionId(), ...(gitRoot !== undefined ? { gitRoot } : {}), env: own });
      saved = confirmProjectProviders({ workspaceRoot: target, entries: providers, save: true, env: own });
      allowFolder({ workspaceRoot: target, review, save: true, env: own }); // what cannot be saved stays out at the next start
    } catch (error) {
      say({ moved: false, reason: "trust-not-saved", detail: describeTrustPersistFailure(error), target, current }, `  Not moved: the trust decision for ${target} could not be saved (${describeTrustPersistFailure(error)}). This chat stays in ${current}.`);
      return;
    }
  } else if (provider.ask !== undefined) {
    const { entry, text } = provider.ask;
    const answer = await askYesNo(input, json, `move this chat to ${target} (/cd). ${printableText(text)}${entry !== undefined ? ` Its .omega/models.json: ${printableText(projectProviderLine(entry))}.` : ""}`, `\n  ${printableText(text)}${entry !== undefined ? `\n  Its .omega/models.json: ${printableText(projectProviderLine(entry))}.` : ""}\n  Move this chat there? [y/N] › `);
    if (answer !== "yes") {
      const how = answer === "no" ? "you did not agree to where its provider connects there." : `nobody could answer this here: ${text} Start omega chat in ${target}, or switch to another provider with /model, then /cd again.`;
      return stay({ reason: answer === "no" ? "provider-declined" : "no-answer", why: how });
    }
    if (entry !== undefined) saved = confirmProjectProviders({ workspaceRoot: target, entries: [entry], save: true, env: there });
  }
  if (!saved && provider.ask !== undefined) return stay({ reason: "answer-not-saved", why: "your answer about its provider could not be saved, so the chat could not start there." });
  // The file may have changed while the question was open: the answer covers what the question showed.
  const { profile, carried: routeThere, provider: after } = await lookThere();
  if (after.refusal !== undefined) return stay(after.refusal);
  if (after.waits === true || after.seen !== provider.seen) return stay({ reason: "provider-changed", why: `what ${target} says about the provider of this chat changed while the question was open; /cd again to see it.` });

  const settings = input.getSettings?.();
  if (settings?.profile !== undefined) {
    const { defaultPermissionProfile, modes } = loadManagedSettings(profile.there).settings;
    if (settings.companyProfile === true && (defaultPermissionProfile ?? modes?.defaultProfile)?.trim() !== settings.profile) return stay({ reason: "permission-profile", why: `your organization's settings do not choose the permission profile of this chat, ${printableText(settings.profile)}, any more. Start omega chat in ${target}.` });
    const found = resolvePermissionProfile(settings.profile, target, profile.there);
    if (!found.ok) return stay({ reason: "permission-profile", why: `the permission profile of this chat does not work there: ${printableText(found.reason)}` });
    const own = resolvePermissionProfile(settings.profile, current, env);
    if (!own.ok || !sameRules(own.profile, found.profile)) return stay({ reason: "permission-profile", why: `the permission profile ${printableText(settings.profile)} has other rules in that folder than here. Choose another one with /permission-profile, or start omega chat in ${target}.` });
  }

  // Carry the conversation into the target folder's store.
  await input.persistCurrent().catch(() => undefined);
  const fromSession = input.getSessionId();
  const provisional = cdRelaunchArgs(input.launchArgs, target, fromSession, routeThere);
  const store = openChatSessionStore(provisional, target);
  const projectId = resolveProjectId(provisional, target);
  const userId = resolveChatUserId(provisional);
  const history = input.getHistory();
  let carried = await createForkedSession(store, input.getAgentSpec(), fromSession, projectId, history, fromSession, userId, input.getUsage?.());
  if (!carried.ok && carried.reason === "session_exists") {
    carried = await createForkedSession(store, input.getAgentSpec(), fromSession, projectId, history, "", userId, input.getUsage?.());
  }
  if (!carried.ok) {
    say({ moved: false, reason: "history-not-carried", detail: carried.reason, target, current }, `  Not moved: the history could not be saved in ${target} (${carried.reason ?? "unknown error"}). This chat stays in ${current}.`);
    return;
  }
  if (carried.durableRunId !== undefined) {
    await updateSessionMetadata(store, carried.durableRunId, {
      movedFrom: { workspace: current, sessionId: fromSession } as unknown as JsonValue
    }).catch(() => undefined);
    await input.keepRouteIn?.(store, carried.durableRunId, profile.there);
  }
  // They wait in the new folder too, held there until the person sends them. A failed write leaves them where they were.
  let waitingLine: string | undefined;
  const carriedRecord = carried.durableRunId;
  if (carriedRecord !== undefined && input.handOverWaiting !== undefined) {
    await input.handOverWaiting(async (state) => {
      await store.update(carriedRecord, { metadata: { [CHAT_TUI_TURN_QUEUE_METADATA_KEY]: state as unknown as JsonValue } });
    }).catch(() => {
      waitingLine = `The messages that still waited were not sent. They are kept in the chat of ${printableName(current)}.`;
    });
  }
  const next = settings === undefined ? undefined : settingsThere(settings, input.launchArgs, target, profile.there);
  const kept = cdRelaunchArgs(input.launchArgs, target, carried.sessionId, routeThere);
  const args = settings === undefined || next === undefined ? kept : argsWithSettings(kept, settings, next.fullAccess, env);
  const profileLine = profile.changed ? `This chat runs in the ${profile.name} profile now.` : undefined;
  const noteLines = [profileLine, waitingLine, ...(next?.notes ?? [])].filter((line) => line !== undefined);
  await input.endCommands?.().catch(() => undefined);
  requestChatRelaunch({ args, cwd: target, ...keptBackendOf(input.launchArgs, args), ...(own !== env ? { env: own } : {}), ...(next !== undefined ? { carried: next.carried } : {}), ...(noteLines.length > 0 ? { note: noteLines.join("\n  ") } : {}) });
  say(
    { moved: true, from: current, target, sessionId: carried.sessionId, turns: carried.turns, relaunch: ["omega", "chat", ...args], ...(profile.changed ? { profile: profile.name } : {}) },
    `  Moving this chat to ${target} (session ${carried.sessionId}, ${carried.turns} turn${carried.turns === 1 ? "" : "s"} kept). Restarting there…`
  );
}

async function askTrust(input: CdSlashCommandInput, target: string, json: boolean, providers: readonly ProjectProviderEntry[], runsOn: string | undefined, review: FolderReview): Promise<CdAnswer> {
  const listed = providers.length > 0 ? ` Its .omega/models.json connects to: ${providers.map((entry) => printableText(projectProviderLine(entry))).join("; ")}.` : "";
  const starts = review.things.length > 0 ? ` It starts by itself: ${review.things.map(folderThingInWords).join("; ")}.` : "";
  const connects = `${listed}${starts}${runsOn !== undefined ? ` ${printableText(runsOn)}` : ""}`;
  return askYesNo(
    input,
    json,
    `trust ${target} and move this chat there (/cd)${connects.length > 0 ? `.${connects}` : ""}`,
    `\n  ${printableName(target)} is not trusted yet. Trusting it lets Omega read its AGENTS.md and project files and run its tools there.${connects}\n  Trust it and move this chat there? [y/N] › `
  );
}

type CdAnswer = "yes" | "no" | "no-answer";

/** `command` is the approval card's text, `prompt` the terminal's question. */
async function askYesNo(input: CdSlashCommandInput, json: boolean, command: string, prompt: string): Promise<CdAnswer> {
  const signal = input.getSignal?.();
  if (input.promptIo.confirm !== undefined) {
    const approved = await confirmAddressed(input.promptIo, {
      command,
      risk: "moderate",
      factor: "directory_trust",
      // Once or deny only: a trust decision is never saved as an approval rule that answers it next time.
      grants: [],
      ...(signal !== undefined ? { signal } : {})
    }).catch(() => false);
    return approved ? "yes" : "no";
  }
  if (json || !input.isTty || input.inputLayer === "ink") {
    return "no-answer";
  }
  // The chat's own control-prompt channel only (no standalone stdin reader is opened here).
  const answer = await withControlPrompt(input.promptIo, {
    ...(signal !== undefined ? { signal } : {})
  }, (session) => session.readLine(() => {
    writeOut(input.io, wrapOutside(prompt, terminalColumns(input.io.stdout)));
  })).catch(() => undefined);
  if (answer === undefined) return "no-answer";
  return /^(y|yes)$/i.test(answer.trim()) ? "yes" : "no";
}

function isDirectory(dir: string): boolean {
  try {
    return existsSync(dir) && statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** Whether two profiles of one name allow the same. Where they come from and how they are described does not count. */
function sameRules(one: PermissionProfile, other: PermissionProfile): boolean {
  const rules = ({ mode, sandboxNetwork, egressAllowlist, confineShell, tools }: PermissionProfile) => ({ mode, sandboxNetwork, egressAllowlist, confineShell, tools });
  return isDeepStrictEqual(rules(one), rules(other));
}

/** What the settings of this chat become in `target`, by the rules of that folder and of the company. */
function settingsThere(now: ChatSettingsNow, launchArgs: readonly string[], target: string, there: NodeJS.ProcessEnv): ReturnType<typeof settingsForNextChat> {
  const { project, config } = readChatConfigScopes(target, there);
  const { settings } = loadManagedSettings(there);
  const named = now.profile === undefined ? undefined : resolvePermissionProfile(now.profile, target, there);
  return settingsForNextChat(now, launchArgs, {
    folder: printableName(target),
    folderMode: project.permissionMode,
    startMode: named?.ok === true ? named.profile.mode : config.permissionMode,
    allowed: (mode) => checkManagedModePolicy(settings, mode).allowed
  });
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { readChatConfigScopes } from "./config.js";
import { checkManagedModePolicy, loadManagedSettings } from "./managed-settings.js";
import { resolvePermissionProfile, type PermissionProfile } from "./permission-profiles.js";
import { isDeepStrictEqual } from "node:util";
import { outsideLines, printableName, terminalColumns, wrapOutside } from "../consent-text.js";
import { allowFolder, folderThingInWords, reviewFolder } from "./folder-review.js";
import type { FolderReview } from "./folder-things.js";
