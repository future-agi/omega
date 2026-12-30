/**
 * Where the rules of `tools.deny` and `tools.ask` are held.
 *
 * - A deny of the company holds for every tool call of this process: core asks {@link holdToolCallsToRules} before it runs any (call-cannot-run.ts there),
 *   so a helper, a served agent, the step of a workflow and a tool that calls another one cannot pass it by.
 * - In a chat a call that a rule names goes to the approval gate, whatever the level is and also when the tool asks nobody by itself
 *   ({@link toolRuleRequirement}). The gate refuses, or shows its card.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  type JsonObject,
  redirectTargetOf,
  type ToolApprovalRequest,
  type ToolCall,
  type ToolDefinition,
  type WebPageFetch,
} from "@omega/core";
import path from "node:path";
import { UNTIL_CLOSED } from "./kept-families.js";
import {
  callFile,
  filesKeptBy,
  isAboutAddresses,
  isPageTool,
  type KeptFiles,
  loadManagedSettings,
  type ManagedToolPolicy,
  managedSettingsStamp,
} from "./managed-settings.js";
import type { SessionToolApprovals } from "./session-tool-approvals.js";
import {
  addressesOfCall,
  type CallRule,
  isOfCompany,
  refusedSearch,
  ruleForCall,
  type RulesOfChat,
} from "./tool-rule-commands.js";
import type { CardYes, ChatConfirmRequest } from "./types.js";
import { RULE_NAMES_CALL } from "./unattended-trust-gate.js";
import { stringField } from "./utils.js";

type CompanySettings = ReturnType<typeof loadManagedSettings>;
/** The company's settings, read again only after one of its files has changed. */
let kept:
  | { readonly env: NodeJS.ProcessEnv; readonly stamp: string; readonly settings: CompanySettings }
  | undefined;
function companySettings(env: NodeJS.ProcessEnv): CompanySettings {
  const stamp = managedSettingsStamp(env);
  if (kept?.env !== env || kept.stamp !== stamp)
    kept = { env, stamp, settings: loadManagedSettings(env) };
  return kept.settings;
}
export const companyToolRules = (env: NodeJS.ProcessEnv): ManagedToolPolicy | undefined =>
  companySettings(env).settings.tools;

export { RULE_NAMES_CALL };

export function toolRuleRequirement(
  env: NodeJS.ProcessEnv,
  profile: () => RulesOfChat["profile"],
  root: () => string | undefined = () => undefined,
): (tool: ToolDefinition | undefined, call: ToolCall) => string | undefined {
  return (_tool, call) =>
    namesIt(() => {
      const company = companyToolRules(env), person = profile();
      const base = { toolName: call.name, arguments: call.arguments, root: root() };
      const direct = ruleForCall(base, { company, profile: person });
      if (direct?.decision === "deny") return direct;
      const command = stringField(call.arguments, "command");
      const started = command === undefined
        ? undefined
        : ruleForCall(base, { company, profile: person }, { commands: [command], unread: false });
      return started?.decision === "deny" ? started : (direct ?? started);
    })
      ? RULE_NAMES_CALL
      : undefined;
}

/** The chat that a page is read for. */
export interface ReadingChat {
  readonly profile: RulesOfChat["profile"];
  readonly canAsk: boolean;
  /** Where a profile of the person's own stands. */
  readonly where?: string | undefined;
}
const readsFor = new AsyncLocalStorage<ReadingChat>();

/** The tool, that knows whose rules hold when the page leads elsewhere. What core notes on the tool's own function holds for this one too. */
export function readsPagesFor(tool: ToolDefinition, chat: () => ReadingChat): ToolDefinition {
  const execute: ToolDefinition["execute"] = (input, context) =>
    readsFor.run(chat(), () => tool.execute(input, context));
  for (const key of Object.getOwnPropertySymbols(tool.execute))
    Object.defineProperty(execute, key, Object.getOwnPropertyDescriptor(tool.execute, key)!);
  return { ...tool, execute };
}

/** The tools of `omega code-worker` by the names that a company writes its rules for. */
const KNOWN_AS = new Map([
  ["terminal.exec", "terminal_exec"],
  ["terminal.read_file", "file_read"],
  ["terminal.view_image", "view_image"],
  ["terminal.write_file", "file_write"],
  ["terminal.list_files", "file_list"],
]);
/** What they read of a call, and how the rules call it. */
const READ_THERE = [
  ["cmd", "command"],
  ["cwd", "cwd"],
  ["stdin", "stdin"],
  ["path", "path"],
] as const;
/** The call as the rules look at it: under its own name, and under the known one with its command where the rules look for that. */
function asRulesKnowIt(
  toolName: string,
  input: JsonObject,
): readonly { readonly toolName: string; readonly arguments: JsonObject }[] {
  const known = KNOWN_AS.get(toolName);
  if (known === undefined) return [{ toolName, arguments: input }];
  // What else stands in such a call changes nothing there, so it changes nothing here.
  const given = Object.fromEntries(
    READ_THERE.flatMap(([name, asKnown]) => {
      const value = stringField(input, name);
      return value === undefined ? [] : [[asKnown, value]];
    }),
  );
  return [known, toolName].map((name) => ({ toolName: name, arguments: given }));
}

/** The chat of this process, as it was given last. */
let chatNow:
  | { readonly profile: () => RulesOfChat["profile"]; readonly canAsk: () => boolean }
  | undefined;

/** What core asks (call-cannot-run.ts there). The answer may come later: cli-main.ts loads this file with the first call. */
export interface HostToolRules {
  refusesCall?: (
    toolName: string,
    input: unknown,
    root?: string,
  ) => string | undefined | Promise<string | undefined>;
  refusesRedirect?: (to: string, from: string) => string | undefined | Promise<string | undefined>;
  keepsFrom?: (root: string) => KeptFiles | undefined;
  /** For a served agent, whose sandbox is its project's own (studio/src/worker/host-rules.ts). */
  refusesSearch?: (
    toolName: string,
    input: unknown,
    root?: string,
  ) => string | undefined | Promise<string | undefined>;
}

/**
 * From now on core asks here before it runs a tool, and before a page leads to another address. `hasGate`: the approval gate of the chat stands in
 * front of the tools and asks what a rule asks about ({@link toolRuleRequirement}). A command without it can only refuse.
 */
export function holdToolCallsToRules(
  env: NodeJS.ProcessEnv,
  {
    hasGate,
    profile,
    canAsk = () => false,
  }: {
    readonly hasGate: boolean;
    /** The profile in use now: Omega's own search leaves out what its deny names, too. */
    readonly profile?: () => RulesOfChat["profile"];
    readonly canAsk?: () => boolean;
  },
): void {
  if (profile !== undefined) chatNow = { profile, canAsk }; // a team that starts later has none to give, and works under the one of its chat
  const host = ((globalThis as Record<symbol, unknown>)[Symbol.for("omega.tools.host-rules")] ??=
    {}) as HostToolRules;
  host.refusesCall = (toolName, input, root) => {
    const settings = companySettings(env);
    if (settings.failClosed === true) return refusedByBrokenFile(settings, hasGate);
    const company = settings.settings.tools;
    if (company?.deny === undefined && company?.ask === undefined) return undefined;
    const rules = asRulesKnowIt(toolName, (input ?? {}) as JsonObject).flatMap((call) => {
      const rule = ruleForCall({ ...call, root }, { company });
      if (rule?.decision === "deny") return rule;
      const commands = commandsWrittenInCall(commandLineFromArgs(call.arguments), [company]);
      const more = withStartedCommands(commands, call.arguments);
      const started =
        more === commands ? undefined : ruleForCall({ ...call, root }, { company }, more);
      return (started?.decision === "deny" ? started : (rule ?? started)) ?? [];
    });
    const rule = rules.find(({ decision }) => decision === "deny") ?? rules[0];
    if (rule?.decision === "deny") return `Blocked by managed settings: ${rule.reason}`;
    if (rule !== undefined && !hasGate)
      ranWithoutAnswer(rule, toolName, "this command cannot ask about it");
    return undefined;
  };
  host.keepsFrom = (at) => alsoOfTheFolder(at, (root) => {
    const company = filesKeptBy(companySettings(env).settings.tools?.deny, root);
    const own = filesKeptBy(chatNow?.profile()?.tools?.deny, root);
    if (own === undefined) return company;
    // The sandbox is made once, and a profile can be changed in the chat: its rules do not close a folder for good.
    const { paths = [], names = [] } = company ?? {};
    return {
      paths,
      names,
      keeps: (file) => company?.keeps(file) === true || own.keeps(file),
      // In a script a file that the message itself names is read as before.
      closedTo: (file) =>
        company?.keeps(file) === true
          ? "company"
          : chatNow?.canAsk() === true && own.keeps(file)
            ? "profile"
            : undefined,
    };
  });
  host.refusesSearch = (toolName, input, root) => {
    const rule = refusedSearch(companyToolRules(env)?.deny, {
      toolName,
      arguments: (input ?? {}) as JsonObject,
      root,
    });
    return rule === undefined ? undefined : `Blocked by managed settings: ${rule}`;
  };
  host.refusesRedirect = (to, from) => {
    const chat = readsFor.getStore();
    const rules: RulesOfChat = { company: companyToolRules(env), profile: chat?.profile };
    const rule = ruleOnPage(to, rules);
    if (rule === undefined) return undefined;
    const whose = rule.of === "company" ? "your company's settings" : "your permission profile";
    if (rule.of === "profile" && chat?.canAsk !== true && !isOfCompany(chat?.profile)) {
      ranWithoutAnswer(rule, "web_fetch", undefined, chat?.where);
      return undefined;
    }
    if (rule.decision === "deny" && to === from)
      return `A rule of ${whose} forbids ${to} (${rule.rule}). Nothing was sent there.`;
    if (rule.decision === "deny")
      return `The page leads to ${to}, and a rule of ${whose} forbids that (${rule.rule}). Nothing was sent there.`;
    // The person said yes to a page of this very site, under the same rule.
    if (ruleOnPage(from, rules)?.rule === rule.rule && siteOf(from) === siteOf(to))
      return undefined;
    if (chat?.canAsk === true)
      return `The page leads to ${to}, and a rule of ${whose} asks before that (${rule.rule}). Nothing was sent there. Read that address itself, and the question comes.`;
    ranWithoutAnswer(rule, "web_fetch");
    return undefined;
  };
  // A call that could not be read is refused: an error here would end the whole message.
  const { refusesCall, refusesSearch, refusesRedirect } = host;
  host.refusesCall = (...given) => orRefused(() => refusesCall(...given));
  host.refusesSearch = (...given) => orRefused(() => refusesSearch(...given));
  host.refusesRedirect = (...given) => orRefused(() => refusesRedirect(...given));
}

const ruleOnPage = (url: string, rules: RulesOfChat): CallRule | undefined =>
  ruleForCall({ toolName: "web_fetch", arguments: { url } }, rules);
/** For a browser, where a click leads on too: whether the company forbids an address. Undefined when no rule of it names one. */
export function pagesDenied(env: NodeJS.ProcessEnv): ((url: string) => boolean) | undefined {
  const deny = (companyToolRules(env)?.deny ?? []).filter(isAboutAddresses);
  return deny.length === 0
    ? undefined
    : (url) => namesIt(() => ruleOnPage(url, { company: { deny } }));
}
const siteOf = (url: string): string | undefined => addressesOfCall("web_fetch", { url })[0]?.host;

const MOST_STEPS = 20; // as many as fetch follows by itself
/**
 * `fetchImpl` for a tool that reads pages by itself, for the address `asked`: before each request the rules are asked, also where a page leads to
 * another one. `refusal` says afterwards which rule stopped it.
 */
export function fetchHeldToRules(
  fetchImpl: WebPageFetch,
  asked: string,
): { readonly fetch: WebPageFetch; readonly refusal: () => string | undefined } {
  let refusal: string | undefined;
  const fetch: WebPageFetch = async (url, init) => {
    const follows = init?.redirect === "follow";
    for (let at = url, steps = 0; ; steps += 1) {
      refusal = await hostRules()?.refusesRedirect?.(at, asked);
      if (refusal !== undefined) throw new Error(refusal);
      const response = await fetchImpl(
        at,
        follows ? { ...init, redirect: "manual" as "follow" } : init,
      );
      const next = follows
        ? redirectTargetOf(response.status, response.headers, new URL(at))
        : undefined;
      if (next === undefined) return response;
      await response.body?.cancel().catch(() => undefined);
      if (steps >= MOST_STEPS) throw new Error("The page leads on too many times.");
      at = next;
    }
  };
  return { fetch, refusal: () => refusal };
}

const hostRules = (): HostToolRules | undefined =>
  (globalThis as Record<symbol, unknown>)[Symbol.for("omega.tools.host-rules")] as
    | HostToolRules
    | undefined;

/** For a tool that the chat itself starts, beside core: why the company does not let it. */
export async function refusedByCompany(
  toolName: string,
  input: unknown,
  root?: string,
): Promise<string | undefined> {
  return hostRules()?.refusesCall?.(toolName, input, root);
}

/** The rule that asks about the change of a file which is now on its way to a card. */
const asksAboutChange = new AsyncLocalStorage<string>();
export const askedByRule = <Result>(rule: string | undefined, ask: () => Result): Result =>
  rule === undefined ? ask() : asksAboutChange.run(rule, ask);
export const isAskedByRule = (): boolean => asksAboutChange.getStore() !== undefined;
/** What a card says without a rule stays on it beside the rule: `git reset --hard` still throws changes away. */
export const besideRule = (says: string | undefined, rule: string): string =>
  says === undefined || says === rule ? rule : `${says}; ${rule}`;
/** The card of a change says why it comes, as the card of a command does: with full access nobody expects it. */
export function withAskingRuleOnCard(request: ChatConfirmRequest): ChatConfirmRequest {
  const rule = asksAboutChange.getStore();
  return rule === undefined
    ? request
    : { ...request, yes: { ...request.yes, always: besideRule(request.yes?.always, rule) } };
}

const told = new Set<string>();
const keyOf = (rule: CallRule): string => `${rule.of} ${rule.decision} ${rule.rule}`;
/** Another part of the program puts the question of this rule, or says that nobody can (company-rules.ts). */
export const isToldElsewhere = (rule: CallRule): void => void told.add(keyOf(rule));
/** Which file it is stands on stderr, for whoever runs the command, and not in the answer: that one can go to a user of a served agent. */
function refusedByBrokenFile({ sourcePath, errors }: CompanySettings, hasGate: boolean): string {
  const fault = errors
    .join(" ")
    .replace(/\p{Cc}+/gu, " ")
    .trim();
  const line = `omega: the company's settings${sourcePath === undefined ? "" : ` (${sourcePath})`} cannot be read, and no tool runs until they are corrected: ${fault}\n`;
  if (!hasGate && !told.has(line)) {
    told.add(line);
    process.stderr.write(line);
  }
  return `Blocked by managed settings: the company's settings cannot be read, and no tool runs until they are corrected.${hasGate ? "" : " The command says on stderr which file it is."}`;
}

/**
 * Nobody is there to answer, and until now this rule asked nobody about such a call: it runs, because an update may not stop a job that ran the day
 * before. Said once for each rule.
 */
export function ranWithoutAnswer(
  rule: CallRule,
  toolName: string,
  why = "nobody is here to answer",
  /** The name of a profile of the person's own, and its file. */
  where?: string,
): void {
  if (told.has(keyOf(rule))) return;
  isToldElsewhere(rule);
  if (where !== undefined) {
    const isDeny = rule.decision === "deny" || rule.isDeny === true;
    const named = `the rule ${JSON.stringify(rule.rule)} in tools.${isDeny ? "deny" : "ask"} of your permission profile ${where}`;
    process.stderr.write(
      isDeny
        ? `omega: ${named} names this call of ${toolName}. Nobody is here to answer, and the rule did not stop it; in a chat with you it holds.\n`
        : `omega: ${named} asks before ${toolName}, and ${why}. The rule did not stop it.\n`,
    );
    return;
  }
  const whose = rule.of === "company" ? "your company's settings" : "your permission profile";
  process.stderr.write(
    `omega: the rule ${JSON.stringify(rule.rule)} in tools.ask of ${whose} asks before ${toolName}, and ${why}. The rule did not stop it. To refuse it here, put the rule into tools.deny.\n`,
  );
}

/** The card for a tool that only looks, and what its wider yes covers: this site, or this folder, for the rest of the chat. */
export interface LookOffer {
  /** An earlier answer covers the call. */
  readonly covered: boolean;
  readonly request: Pick<ChatConfirmRequest, "command" | "grants" | "onApprovalScope"> & {
    readonly yes: CardYes;
  };
}

/** Omega's own tools that look at files, by the name of the argument that says where. */
const LOOKS_IN: Readonly<Record<string, "file" | "folder">> = {
  file_read: "file",
  extract_pdf: "file",
  extract_spreadsheet: "file",
  view_image: "file",
  grep: "folder",
  file_search: "folder",
  workspace_search: "folder",
  file_list: "folder",
  find_files: "folder",
};
const MOST_ADDRESSES = 10;

/** Undefined for a tool that writes, sends or runs something, and for one that is not Omega's own: a rule asks about those every time. */
export function lookOffer(
  builtIn: string,
  request: ToolApprovalRequest,
  rule: CallRule,
  {
    answers,
    root,
    trustedFolder,
    objection,
  }: {
    readonly answers: SessionToolApprovals;
    readonly root: string;
    readonly trustedFolder: boolean;
    /** Of a page: why Omega asks about this very address, with or without a rule (web-yes.ts). A yes for the site does not speak for it. */
    readonly objection: string | undefined;
  },
): LookOffer | undefined {
  const because = `${rule.of === "company" ? "your company's rules say" : "your permission profile says"} so (${rule.rule})${objection === undefined ? "" : `, and ${objection}`}`;
  const offer = (
    what: string,
    title: string,
    about: string,
    keys: readonly string[],
    covers: readonly string[],
    words: string,
    note: string,
    canKeep = keys.length > 0,
  ): LookOffer => {
    const keep = canKeep
      ? covers.map((one, at) => answers.onCard(keys[at]!, request, trustedFolder, one))
      : [];
    return {
      covered: keys.length > 0 && keys.every((key) => answers.allows(key, request, trustedFolder)),
      request: {
        command: what,
        grants: canKeep ? ["session"] : [],
        ...(canKeep
          ? {
              onApprovalScope: (scope) => {
                if (scope === "session") for (const one of keep) one();
              },
            }
          : {}),
        yes: {
          title,
          about,
          because,
          ...(objection === undefined ? { onlyReads: true as const } : {}),
          ...(canKeep
            ? { again: `don't ask again for ${words} ${UNTIL_CLOSED}`, brief: words, note }
            : {}),
        },
      },
    };
  };
  if (isPageTool(builtIn) && builtIn !== "fetch_url") {
    const addresses = addressesOfCall(builtIn, request.arguments);
    const shown = addresses.map((one) => one.shown);
    const hosts = [...new Set(addresses.flatMap(({ host }) => (host === undefined ? [] : [host])))];
    const more = shown.length > MOST_ADDRESSES ? [`and ${shown.length - MOST_ADDRESSES} more`] : [];
    const areRead = addresses.every(({ host }) => host !== undefined);
    return offer(
      [...shown.slice(0, MOST_ADDRESSES), ...more].join("\n"),
      shown.length === 1 ? "read a web page" : `read ${shown.length} web pages`,
      shown.length === 1 ? "address" : "addresses",
      areRead && objection === undefined ? hosts.map((host) => `${LOOK} page ${host}`) : [],
      hosts,
      hosts.join(", "),
      "Another site still asks.",
      hosts.length > 0 && areRead && objection === undefined && shown.length <= MOST_ADDRESSES,
    );
  }
  if (builtIn === "web_search")
    return offer(
      stringField(request.arguments, "query") ?? "",
      "search the web",
      "search",
      [`${LOOK} search`],
      ["searches"],
      "searches",
      "Pages still ask.",
    );
  const looksAt = LOOKS_IN[builtIn];
  if (looksAt === undefined) return undefined;
  const given = stringField(request.arguments, "path") ?? ".";
  // Where it really is: a link in this folder can lead to another one.
  const [top, place] = [".", given].map((one) =>
    path.normalize(callFile(one, root).tops.at(-1) ?? one),
  ) as [string, string];
  const folder = looksAt === "file" ? path.dirname(place) : place;
  // A yes to a folder above covers this one.
  const above: string[] = [];
  for (let one = folder; ; one = path.dirname(one)) {
    above.push(one);
    if (path.dirname(one) === one) break;
  }
  const known = above.find((one) => answers.allows(`${LOOK} in ${one}`, request, trustedFolder));
  const shows =
    folder === top
      ? path.basename(top)
      : path.relative(top, folder).startsWith("..")
        ? folder
        : path.join(path.basename(top), path.relative(top, folder));
  const pattern =
    stringField(request.arguments, "pattern") ?? stringField(request.arguments, "query");
  const made = offer(
    pattern === undefined ? given : `${pattern} in ${given}`,
    looksAt === "file"
      ? "read a file"
      : builtIn === "file_list"
        ? "list a folder"
        : "search in files",
    looksAt === "file" ? "file" : "folder",
    [`${LOOK} in ${folder}`],
    [folder],
    `reading and searching in ${shows}`,
    "It covers the folders under it. Another folder still asks.",
  );
  return known === undefined ? made : { ...made, covered: true };
}
const LOOK = "rule-look";

/** Whether a rule names a call. One that cannot be read counts as named: the gate decides about it, and refuses it. */
function namesIt(rule: () => CallRule | undefined): boolean {
  try {
    return rule() !== undefined;
  } catch {
    return true;
  }
}
function orRefused<Said>(says: () => Said): Said | string {
  try {
    return says();
  } catch (error) {
    return whyNotRead(error);
  }
}
import { whyNotRead } from "./tool-rule-commands.js"; // last, so the lines above keep their numbers

/** A copy of the open folder that agents work in: `<folder>/.omega/society-copies/<run>/root`. */
const COPY = /^(.+?)[\\/]\.omega[\\/]society-copies[\\/][^\\/]+[\\/]root(?=[\\/]|$)/u;

/**
 * In a copy of the folder a rule closes the same files as in the folder itself. One that names a place from the top of the disk
 * says the folder's name, and a search in the copy would read the file there.
 */
function alsoOfTheFolder(
  root: string,
  closedAt: (root: string) => KeptFiles | undefined,
): KeptFiles | undefined {
  const own = closedAt(root);
  const found = COPY.exec(root);
  if (found === null) return own;
  const [copy, folder] = [found[0]!, found[1]!];
  const there = closedAt(folder);
  if (there === undefined) return own;
  const move = (place: string, from: string, to: string): string => {
    const inside = path.relative(from, place);
    return inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)
      ? place
      : path.join(to, inside);
  };
  const isOf = (kept: KeptFiles | undefined, file: string): "company" | "profile" | undefined =>
    kept?.closedTo === undefined
      ? kept?.keeps(file) === true
        ? "company"
        : undefined
      : kept.closedTo(file);
  const inFolder = (file: string): string => move(path.resolve(root, file), copy, folder);
  return {
    paths: [...new Set([...(own?.paths ?? []), ...there.paths.map((one) => (path.isAbsolute(one) ? move(one, folder, copy) : one))])],
    names: [...new Set([...(own?.names ?? []), ...there.names])],
    keeps: (file) => own?.keeps(file) === true || there.keeps(inFolder(file)),
    closedTo: (file) => isOf(own, file) ?? isOf(there, inFolder(file)),
  };
}
import { withStartedCommands } from "./company-rules.js"; // last, so the lines above keep their numbers
import { commandsWrittenInCall } from "./tool-rule-commands.js";
import { commandLineFromArgs } from "./utils.js";
