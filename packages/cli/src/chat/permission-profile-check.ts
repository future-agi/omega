/**
 * What a mistake in permission-profiles.json does to the profile a start asks for.
 *
 * The reader (permission-profiles.ts) skips what it cannot use, so a profile with `"deny": "shell"` ran without that
 * rule and nobody was told. A mistake that loses something the profile was to forbid is a reason not to start when the
 * person's own file has it. In a project's file it is a line that says which limit is not in force: a spelling mistake in
 * a repository must not stop somebody's script. Any other mistake is a line that says what has no effect. Every key of a profile goes through
 * {@link checkEntry}: a known one for its value, any other for whether it was meant to limit something.
 */
import type { SandboxNetworkPolicy } from "@omega/core";
import { readTextFileSync } from "../json-file.js";
import { ownField, regExpTest } from "../own-fields.js";
import { editDistance } from "../provider-name-refusal.js";
import { directoryTrustAllowsRelaxations } from "./directory-trust.js";
import { normalizeSandboxNetworkPolicy } from "./managed-settings.js";
import type { ChatPermissionMode } from "./operator-state.js";
import {
  projectPermissionProfilesPath,
  userPermissionProfilesPath,
  type PermissionProfile,
  type ResolvePermissionProfileResult,
} from "./permission-profiles.js";
import { printableLine } from "./terminal-text-sanitizer.js";

type Fields = Record<string, unknown>;

export interface Mistakes {
  /** Rules and limits the profile asks for that would not be applied. */
  readonly lost: string[];
  /** Parts without an effect that take no protection away. */
  readonly noEffect: string[];
}

export const isFields = (value: unknown): value is Fields =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const letters = (key: string): string => key.toLowerCase().replace(/[^a-z]/g, "");
/** `autoApprove` and `auto_approve` as `auto`, `approve`. */
const words = (key: string): readonly string[] =>
  key
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z]+/);
/** Whether `key` reads as another spelling of `name` (`denny`, `Deny`, `sandbox_network`). */
const isSpellingOf = (key: string, name: string): boolean =>
  editDistance(letters(key), letters(name)) <= (name.length > 8 ? 2 : 1);
/** A value that asks for nothing. */
export const isEmpty = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  value === false ||
  (typeof value === "string" && value.trim() === "") ||
  (typeof value === "object" && Object.keys(value).length === 0);

/** Values that ask for an open network, so nothing is lost when they are not read. */
const OPEN = new Set(["on", "true", "yes", "1", "enabled", "open", "all", "any", "unrestricted"]);

/** Whether a network value that Omega does not know plainly asks for an open network. */
export function asksForOpenNetwork(value: unknown): boolean {
  return value === true || (typeof value === "string" && OPEN.has(value.trim().toLowerCase()));
}

export const NETWORK_VALUES = "full, allowlist (or egress) or off (or none)";

/** A value that Omega does not know, as a refusal quotes it: one printable line, and short. */
export function quotedValue(value: unknown): string {
  if (typeof value === "object" && value !== null)
    return Array.isArray(value) ? "a list" : "an object";
  const text = JSON.stringify(value) ?? "nothing";
  return printableLine(text.length > 60 ? `${text.slice(0, 60)}…"` : text);
}

/** Keys with words for people, not for Omega. */
const REMARK =
  /^(?:comments?|notes?|description|title|name|label|owner|author|team|reason|why|version|tags|meta|metadata|[^a-z].*)$/i;
/** Words that make a key one for people, whatever else is in it (`denyMessage`, `blockedBy`). */
const REMARK_WORD =
  /^(?:message|msg|reason|by|owner|comment|text|note|label|description|title|hint)s?$/;
export const isRemark = (key: string): boolean =>
  regExpTest(REMARK, key) || words(key).some((word) => regExpTest(REMARK_WORD, word));
/** Names of a list of tools that are off, or that wait for a yes. The second only counts inside `tools`. */
const LIMITING_LIST =
  /^(?:(?:disabled?|excluded?|restricted)tools?|(?:requires?|needs?)(?:approval|confirmation))$/;
const LIMITING_LIST_IN_TOOLS = /^(?:disabled?|excluded?|restricted|confirm|approval)$/;
/** A list of the only tools there may be (`only`, `onlyServers`). `readOnly` says what a tool does, `askOnlyOnce` asks. */
const isOnlyList = (key: string, value: unknown): boolean =>
  Array.isArray(value) &&
  value.length > 0 &&
  !forbids(key) &&
  words(key).some((word, at, all) => word === "only" && all[at - 1] !== "read");
/** Words of a rule that forbids, or asks first. */
const FORBIDS =
  /^(?:den(?:y|ied|ies)|disallow|forbid|block|blacklist|prohibit|ban(?:ned)?$|ask(?:s|ing)?$)/;
const ASKS = /^(?:ask|aks|confirm|prompt|requir|need|approval)/;
/** Words that turn an allowing word around (`require_approve`, `notAllowed`). */
const TURNS =
  /^(?:not$|never|requir|need|confirm|prompt|dis|reject|refus|restrict|exclud|un|danger|before)/;
const ALLOWS = /^(?:allow|permit|auto|(?:pre)?approve[ds]?$|enable|accept|grant|white|safe|trust)/;

const forbids = (key: string): boolean =>
  words(key).some((word) => regExpTest(FORBIDS, word)) ||
  (letters(key).length > 3 && isSpellingOf(key, "deny")) ||
  letters(key) === "aks";
const turns = (key: string): boolean => words(key).some((word) => regExpTest(TURNS, word));
const allows = (key: string): boolean =>
  !turns(key) && words(key).some((word) => regExpTest(ALLOWS, word));

/** A value that is itself a rule: `"terminal_exec": "deny"`. */
const RULE_TEXT = /^\s*(?:deny|denied|ask|block|blocked|forbid|forbidden|disallow|disallowed)\s*$/i;
/** `off` for a tool switches it off, for a rule (`"ask": "never"`) it takes the rule away. */
const OFF = /^\s*(?:off|no|none|never|disabled?|false)\s*$/i;
const isOff = (value: unknown): boolean =>
  value === false || (typeof value === "string" && regExpTest(OFF, value));
/** A key that names a tool (`terminal_exec`, `bash`, `mcp:github`), and not a setting such as `verbose`. */
const TOOL =
  /^(?:terminal|shell|bash|exec|execute|command|file|read|write|edit|patch|delete|web|fetch|search|browser|http|git|mcp)$/;
const namesTool = (key: string): boolean =>
  !allows(key) &&
  !turns(key) &&
  (words(key).some((word) => regExpTest(TOOL, word)) || regExpTest(/[.:*/]/, key));

/** Whether a part that is not read was meant to forbid something, or to ask first. */
export function isLostRule(
  key: string,
  value: unknown,
  place: "profile" | "tools" | "inside",
): boolean {
  if (isRemark(key) || typeof value === "number") return false;
  if (forbids(key)) return !isEmpty(value) && !isOff(value);
  if (isOff(value)) return place === "tools" && namesTool(key);
  if (isEmpty(value)) return false;
  if (isFields(value)) return hasLostRule(value);
  if (place === "tools" && isOnlyList(key, value)) return true;
  if (allows(key)) return false;
  if (Array.isArray(value))
    return (
      regExpTest(LIMITING_LIST, letters(key)) ||
      (place === "tools" && regExpTest(LIMITING_LIST_IN_TOOLS, letters(key))) ||
      value.some((item) => isFields(item) && hasLostRule(item))
    );
  return typeof value === "string" && regExpTest(RULE_TEXT, value);
}

const hasLostRule = (part: Fields): boolean =>
  Object.keys(part).some((key) => isLostRule(key, ownField(part, key), "inside"));

/** Which list a rule that is not read belongs in. */
export function listFor(key: string, value: unknown): string {
  if (typeof value === "string" && regExpTest(/^\s*ask\s*$/i, value)) return "ask";
  if (words(key).some((word) => regExpTest(ASKS, word))) return "ask";
  return forbids(key) || typeof value === "string" || value === false ? "deny" : "deny or ask";
}

/** Whether the lists that are read hold the same rule already, so nothing is lost with this one. */
function isHeldAlready(key: string, value: unknown, tools: unknown): boolean {
  if (!isFields(tools) || isOnlyList(key, value)) return false;
  const lists = listFor(key, value) === "ask" ? ["deny", "ask"] : ["deny"];
  const held: readonly unknown[] = lists.flatMap((name) => ownField(tools, name) ?? []);
  const rules = !forbids(key) && !Array.isArray(value) ? [key] : [value].flat();
  return rules.every((rule) => held.includes(rule));
}

const NETWORK_KEY = /^(?:sandbox)?(?:net|network|internet)(?:policy|access|mode)?$/;
const HOSTS_KEY =
  /^(?:egress(?:hosts|domains|list)?|allow(?:ed)?(?:hosts|domains)|(?:network|hosts?|domains?)allowlist|hosts|domains)$/;

const isHostsKey = (key: string): boolean =>
  isSpellingOf(key, "egressAllowlist") || regExpTest(HOSTS_KEY, letters(key));

/**
 * Whether a network value that is not read may have been meant to limit the network. Where `inForce` is the list of
 * hosts, a block is asked for what limits more than that: its own list of hosts is looked at by {@link hostsIn}.
 */
function limitsNetwork(value: unknown, inForce?: SandboxNetworkPolicy): boolean {
  const isListed = inForce === "egress";
  if (value === undefined || value === null || asksForOpenNetwork(value)) return false;
  if (typeof value === "number") return false;
  if (typeof value === "string") {
    const written = normalizeSandboxNetworkPolicy(value);
    return (
      value.trim() !== "" && written !== "full" && (written === undefined || written !== inForce)
    );
  }
  if (!isFields(value)) return !(isListed && Array.isArray(value));
  return Object.keys(value).some((key) => {
    const part = ownField(value, key);
    if (regExpTest(REMARK, key)) return false;
    if (isListed && (isHostsKey(key) || isAllowKey(key))) return false;
    if (isListed && typeof part === "string" && normalizeSandboxNetworkPolicy(part) === "egress")
      return false;
    if (typeof part === "string" && !regExpTest(RULE_TEXT, part))
      return ["none", "egress"].includes(normalizeSandboxNetworkPolicy(part) ?? "");
    return (
      part === false || (Array.isArray(part) && part.length > 0) || isLostRule(key, part, "inside")
    );
  });
}

/** The network of a `sandbox` block, as the managed settings have it. */
const networkOf = (sandbox: Fields): unknown =>
  Object.keys(sandbox)
    .filter((key) => regExpTest(NETWORK_KEY, letters(key)))
    .map((key) => ownField(sandbox, key))
    .find((value) => limitsNetwork(value));

const isAllowKey = (key: string): boolean => regExpTest(/^allow(?:ed|list)?$/, letters(key));

/** The hosts listed in a block that is not read: `"network": {"allow": [...]}`, `"sandbox": {"egressAllowlist": [...]}`. */
function hostsIn(block: unknown, isNetwork: boolean): unknown {
  if (Array.isArray(block)) return isNetwork ? block : undefined;
  if (!isFields(block)) return undefined;
  return Object.keys(block)
    .filter((key) => isHostsKey(key) || (isNetwork && isAllowKey(key)))
    .map((key) => ownField(block, key))
    .find(limitsHosts);
}

/** The hosts of a `sandbox` block, in it or in its network. */
const hostsOf = (sandbox: Fields): unknown =>
  hostsIn(sandbox, false) ?? hostsIn(networkOf(sandbox), true);

/** Whether a host list that is not read leaves some hosts out. */
const limitsHosts = (value: unknown): boolean =>
  !isEmpty(value) &&
  !asksForOpenNetwork(value) &&
  ![value].flat().some((host) => host === "*" || host === "full");

/** The keys of `tools`. */
export function checkTools(tools: Fields, found: Mistakes): void {
  for (const key of Object.keys(tools)) {
    const value = ownField(tools, key);
    if (value === undefined || value === null) continue;
    if (key === "deny" || key === "ask") {
      if (!Array.isArray(value))
        (isEmpty(value) || isOff(value) || typeof value === "number"
          ? found.noEffect
          : found.lost
        ).push(`tools.${key} is not a list, as in "${key}": ["terminal_exec"]`);
      else if (value.some((item) => typeof item === "object" && !isEmpty(item)))
        found.lost.push(`an item of tools.${key} is not a name, as in "${key}": ["terminal_exec"]`);
      else if (value.some((item) => typeof item !== "string" || item.trim() === ""))
        found.noEffect.push(`an item of tools.${key} is not a name`);
    } else if (key === "allow") {
      if (!Array.isArray(value)) found.noEffect.push("tools.allow is not a list");
      else if (value.some((item) => typeof item !== "string" || item.trim() === ""))
        found.noEffect.push("an item of tools.allow is not a name");
    } else if (isLostRule(key, value, "tools") && !isHeldAlready(key, value, tools)) {
      const list = listFor(key, value);
      const isTool = !forbids(key) && (typeof value === "string" || value === false);
      const instead = isTool ? `"${list}": ["${key}"]` : `it as ${list}`;
      found.lost.push(
        `"${key}" in tools is not read (write ${isOnlyList(key, value) ? "the tools that are not in it as deny" : instead})`,
      );
    } else if (Array.isArray(value) && !isEmpty(value) && !isRemark(key))
      found.noEffect.push(
        `the list "${key}" in tools is NOT in force, because "${key}" is not read there`,
      );
    else if (!regExpTest(REMARK, key)) found.noEffect.push(`"${key}" in tools is not read`);
  }
}

/** What a start sets besides the profile. A mistake in a part that is set there, or limited there anyway, loses nothing. */
export interface SetElsewhere {
  /** The network of the managed settings or the flag, which count before the profile. */
  readonly network?: SandboxNetworkPolicy | undefined;
  /** The network that counts when the profile has none: the environment's, or a flag that does not lift the profile's. */
  readonly networkOtherwise?: SandboxNetworkPolicy | undefined;
  /** Whether the managed settings or the flag have the host list. */
  readonly hosts?: boolean;
  /** Whether a profile that lists hosts limits the network to them, whatever its sandboxNetwork says. */
  readonly hostsLimit?: boolean;
  /** Whether the managed settings or the environment decide how the shell is confined. */
  readonly confinement?: boolean;
  /** Whether a flag has the mode. */
  readonly mode?: boolean;
}

/** What the reader does not use of one profile. A field that is `null` asks for nothing. `confine` says how to confine. */
export function checkEntry(
  entry: Fields,
  confine = "start with OMEGA_SHELL_CONFINEMENT=required",
  elsewhere: SetElsewhere = {},
): Mistakes {
  const found: Mistakes = { lost: [], noEffect: [] };
  const tools = ownField(entry, "tools");
  const network = ownField(entry, "sandboxNetwork");
  const written = typeof network === "string" ? normalizeSandboxNetworkPolicy(network) : undefined;
  const hosts = ownField(entry, "egressAllowlist");
  const listed = Array.isArray(hosts)
    ? hosts.filter((host) => typeof host === "string" && host.trim() !== "")
    : [];
  const isHeldByHosts = elsewhere.hostsLimit === true && written !== "none" && listed.length > 0;
  const applied = isHeldByHosts ? "egress" : (written ?? elsewhere.networkOtherwise);
  const decided = ownField(elsewhere, "network");
  /** A network that is off already, or limited the same way, loses nothing. */
  const canLoseNetwork = decided === undefined && applied !== "none";
  const losesNetwork = (value: unknown): boolean => canLoseNetwork && limitsNetwork(value, applied);
  const losesHosts = (value: unknown): boolean =>
    elsewhere.hosts !== true &&
    decided !== "full" &&
    (decided ?? applied) !== "none" &&
    limitsHosts(value) &&
    !(listed.length > 0 && listed.every((host) => [value].flat().includes(host)));
  for (const key of Object.keys(entry)) {
    const value = ownField(entry, key);
    if (value === undefined || value === null || key === "mode" || regExpTest(REMARK, key))
      continue;
    const lose = (isLost: boolean, text: string): void => {
      (isLost ? found.lost : found.noEffect).push(text);
    };
    const name = letters(key);
    const loseBlock = (blockNetwork: unknown, blockHosts: unknown): void => {
      const hasHosts = blockHosts !== undefined;
      const isHostsOnly =
        hasHosts && written !== undefined && !limitsNetwork(blockNetwork, written);
      lose(
        losesNetwork(blockNetwork) || losesHosts(blockHosts),
        `"${key}" is not read (write ${isHostsOnly ? "" : `sandboxNetwork: ${NETWORK_VALUES}${hasHosts ? ", and " : ""}`}${hasHosts ? "the hosts as egressAllowlist" : ""})`,
      );
    };
    if (key === "sandboxNetwork") {
      if (typeof value !== "string" || normalizeSandboxNetworkPolicy(value) === undefined)
        lose(
          canLoseNetwork &&
            !isHeldByHosts &&
            !(typeof value === "string" && value.trim() === "") &&
            !asksForOpenNetwork(value),
          `sandboxNetwork is not ${NETWORK_VALUES}, but ${quotedValue(value)}`,
        );
    } else if (key === "egressAllowlist") {
      if (!Array.isArray(value))
        lose(losesHosts(value), 'egressAllowlist is not a list, as in ["example.com"]');
      else if (value.some((item) => typeof item !== "string" || item.trim() === ""))
        lose(false, "an item of egressAllowlist is not a name");
    } else if (key === "tools") {
      if (isFields(value)) checkTools(value, found);
      else
        lose(
          !isEmpty(value) && !asksForOpenNetwork(value) && value !== "*",
          "tools is not an object with the lists deny and ask",
        );
    } else if (isSpellingOf(key, "tools") && typeof value === "object") {
      const inside: Mistakes = { lost: [], noEffect: [] };
      if (isFields(value)) checkTools(value, inside);
      const hasRule = isFields(value)
        ? inside.lost.length > 0 ||
          !isEmpty(ownField(value, "deny")) ||
          !isEmpty(ownField(value, "ask"))
        : !isEmpty(value);
      lose(hasRule, `"${key}" is not read (write tools)`);
    } else if (isSpellingOf(key, "sandboxNetwork") || regExpTest(NETWORK_KEY, name))
      loseBlock(value, hostsIn(value, true));
    else if (
      name === "sandbox" &&
      isFields(value) &&
      (losesNetwork(networkOf(value)) || losesHosts(hostsOf(value)))
    )
      loseBlock(networkOf(value), hostsOf(value));
    else if (isHostsKey(key))
      lose(losesHosts(value), `"${key}" is not read (write egressAllowlist)`);
    else if (
      (name.includes("confine") && (value === "required" || value === true)) ||
      (name === "sandbox" && isFields(value) && ownField(value, "confineShell") === "required")
    )
      lose(
        elsewhere.confinement !== true,
        `"${key}" is not read (take it out${elsewhere.confinement === true ? "; how the shell is confined is set elsewhere" : `, and ${confine}`})`,
      );
    else if (isLostRule(key, value, "profile") && !isHeldAlready(key, value, tools))
      lose(true, `"${key}" is not read there (write it as ${listFor(key, value)} inside tools)`);
    else lose(false, `"${key}" is not read`);
  }
  return found;
}

/** The modes, the one that lets the least happen first. */
const MODES: readonly ChatPermissionMode[] = ["plan", "default", "auto-edit", "full-access"];
const isMode = (value: unknown): boolean => MODES.some((mode) => mode === value);

/**
 * Whether an entry without a usable mode sets a limit that the start may not have. `used` is the profile that takes its
 * place, and `inForce` the network and the hosts the start has with it.
 */
function entryLimits(
  entry: unknown,
  used: PermissionProfile | undefined,
  inForce: Fields,
  elsewhere: SetElsewhere,
): boolean {
  const typed = isFields(entry) ? ownField(entry, "mode") : entry;
  if (typeof typed === "string" && used !== undefined && elsewhere.mode !== true) {
    const meant =
      letters(typed) === "readonly" ? 0 : MODES.findIndex((mode) => isSpellingOf(typed, mode));
    if (meant >= 0 && meant < MODES.indexOf(used.mode)) return true;
  }
  if (!isFields(entry)) return false;
  const tools = ownField(entry, "tools");
  // No part of the entry is read, so each is looked at as an unread one beside what is in force.
  const isLostBeside = (part: Fields): boolean =>
    checkEntry({ ...part, ...inForce }, undefined, elsewhere).lost.length > 0;
  const isRuleLost = (list: "deny" | "ask"): boolean => {
    const rules = isFields(tools) ? ownField(tools, list) : undefined;
    const held = [
      ...(used?.tools?.deny ?? []),
      ...(list === "ask" ? (used?.tools?.ask ?? []) : []),
    ];
    return !isEmpty(rules) && ![rules].flat().every((rule) => held.some((name) => name === rule));
  };
  return (
    isRuleLost("deny") ||
    isRuleLost("ask") ||
    isLostBeside(entry) ||
    isLostBeside({
      network: ownField(entry, "sandboxNetwork"),
      hosts: ownField(entry, "egressAllowlist"),
    })
  );
}

/** The profiles of a file, `undefined` when there is no file, or why none of them can be read. The text is not quoted. */
function profilesIn(file: string): Fields | string | undefined {
  try {
    const root: unknown = JSON.parse(readTextFileSync(file));
    if (!isFields(root)) return "it holds no profiles";
    const profiles = ownField(root, "profiles");
    return isFields(profiles) ? profiles : root;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    return error instanceof SyntaxError
      ? "it is not valid JSON"
      : `it could not be read (${code ?? "read error"})`;
  }
}

/** Whether the project has a profile of the name that counts only once the folder is trusted, as it may be in this start. */
export function hasProfileOnceTrusted(
  name: string,
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
): boolean {
  if (directoryTrustAllowsRelaxations({ workspaceRoot, env })) return false;
  const profiles = profilesIn(projectPermissionProfilesPath(workspaceRoot));
  return isFields(profiles) && ownField(profiles, name) !== undefined;
}

export interface ProfileFileCheck extends Readonly<Mistakes> {
  readonly file: string;
  /** Whether it is the person's own file, and not a project's. */
  readonly own: boolean;
  /** Whether the profile is read from this file. A file above it, or its entry there, could not be used. */
  readonly used: boolean;
}

/**
 * The check of the profile `name` in each file that has a say, highest precedence first, down to the one it is read
 * from. A file, or an entry in it, that cannot be used at all is passed over, as the reader does.
 */
export function checkProfileFiles(
  name: string,
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
  used?: PermissionProfile,
  elsewhereFor: (source: "project" | "user") => SetElsewhere = () => ({}),
): readonly ProfileFileCheck[] {
  const own = userPermissionProfilesPath(env);
  const project = directoryTrustAllowsRelaxations({ workspaceRoot, env })
    ? projectPermissionProfilesPath(workspaceRoot)
    : undefined;
  const besideUsed = elsewhereFor(used?.source === "project" ? "project" : "user");
  const typedNetwork = ownField(besideUsed, "network");
  // The hosts of a flag or of the managed settings take the place of the profile's, and are not known here. A full
  // network from there lifts them.
  const hasOwnHosts = besideUsed.hosts !== true && typedNetwork !== "full";
  const inForce = {
    sandboxNetwork: typedNetwork ?? used?.sandboxNetwork ?? besideUsed.networkOtherwise,
    egressAllowlist: hasOwnHosts ? used?.egressAllowlist : undefined,
  };
  const checks: ProfileFileCheck[] = [];
  // One file is both where the home folder is the workspace. It is the project's there, as for the reader.
  for (const file of new Set([project ?? own, own])) {
    const profiles = profilesIn(file);
    if (profiles === undefined) continue;
    if (typeof profiles === "string") {
      checks.push({ file, own: file === own, used: false, lost: [], noEffect: [profiles] });
      continue;
    }
    const entry = ownField(profiles, name);
    if (entry === undefined) continue;
    const elsewhere = elsewhereFor(file === project ? "project" : "user");
    if (isFields(entry) && isMode(ownField(entry, "mode"))) {
      checks.push({
        file,
        own: file === own,
        used: true,
        ...checkEntry(entry, undefined, elsewhere),
      });
      break;
    }
    const mode = isFields(entry) ? ownField(entry, "mode") : undefined;
    const why = `"${name}" there needs a mode: default, auto-edit, plan or full-access${mode === undefined ? "" : `, not ${quotedValue(mode)}`}`;
    const isLost = entryLimits(entry, used, inForce, elsewhere);
    checks.push({
      file,
      own: file === own,
      used: false,
      lost: isLost ? [why] : [],
      noEffect: isLost ? [] : [why],
    });
  }
  return checks;
}

export interface ProfileCheckTexts {
  /** Why the profile is not used. */
  readonly refusal?: string;
  /** What has no effect. */
  readonly note?: string;
}

/**
 * {@link checkProfileFiles} in words, for what `resolvePermissionProfile` found under the name. A file names its own keys
 * and profiles, so each text is one printable line: a key cannot add a line that says all is well. `elsewhere` decides
 * whether the start stops, and `inForce` what is said: a flag that no longer lifts the rule of a file does not stop it.
 */
export function profileCheckTexts(
  name: string,
  found: ResolvePermissionProfileResult,
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
  elsewhere: SetElsewhere = {},
  inForce: (source: "project" | "user") => SetElsewhere = () => elsewhere,
): ProfileCheckTexts {
  const { refusal, note } = checkTexts(name, found, workspaceRoot, env, elsewhere, inForce);
  return {
    ...(refusal !== undefined ? { refusal: printableLine(refusal) } : {}),
    ...(note !== undefined ? { note: printableLine(note) } : {}),
  };
}

function checkTexts(
  name: string,
  found: ResolvePermissionProfileResult,
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
  elsewhere: SetElsewhere,
  inForce: (source: "project" | "user") => SetElsewhere,
): ProfileCheckTexts {
  const profile = found.ok ? found.profile : undefined;
  if (profile?.source === "managed" || (!found.ok && found.unknown !== true)) return {};
  const checksWith = (set: (source: "project" | "user") => SetElsewhere) =>
    checkProfileFiles(name, workspaceRoot, env, profile, set);
  const checks = checksWith(inForce);
  const first = checks[0];
  if (first === undefined) return {};
  if (profile === undefined)
    return {
      refusal: `Permission profile "${name}" could not be read from ${first.file}: ${[...first.lost, ...first.noEffect].join("; ")}.`,
    };
  const losing = checksWith(() => elsewhere).find((check) => check.own && check.lost.length > 0);
  if (losing !== undefined)
    return {
      refusal: `Permission profile "${name}" was not used, because a limit it sets would be missing: ${losing.lost.join("; ")}. Fix it in ${losing.file}.`,
    };
  const instead =
    profile.source === "builtin" ? `the built-in "${name}"` : `the "${name}" of your own file`;
  const notes = checks.flatMap((check) => {
    const used = check.used ? "" : `, and ${instead} is used`;
    return [
      ...(check.lost.length > 0
        ? [
            `a limit of permission profile "${name}" is NOT in force: ${check.lost.join("; ")}${used}. Fix it in ${check.file}.`,
          ]
        : []),
      ...(check.noEffect.length > 0
        ? [`${check.file} has a part without effect: ${check.noEffect.join("; ")}${used}.`]
        : []),
    ];
  });
  return notes.length === 0 ? {} : { note: notes.join(" ") };
}
