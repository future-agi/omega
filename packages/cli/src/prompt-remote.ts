import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  FilePromptRegistry, containsSecretPattern, createPromptVersion, diffPromptVersions, maskKnownSecretSpellings, promptVersionDiffToJson, promptVersionToJson,
  secretValueSpellings, withFileStoreLock, type PromptVersion
} from "@omega/core";
import { cutForDisplay, maskForDisplay } from "./display-cut.js";
import { hasSecretShape } from "./environment-variable-name.js";
import { ownField, regExpReplace, regExpTest, splitLiteral } from "./own-fields.js";
import { ProfileTokenFileError, readProfileTokenFile } from "./profile-token-file.js";
import {
  activeProfileConnection, bearerSource, hasRunConnectionFlag, jsonLine, RemoteError, RemoteStatusError, request, selectPair, serverUrl, UsageError,
  type ConnectionTier
} from "./runs-remote.js";
import { isUnreadableTokenFile, unreadableTokenFileMessage } from "./token-file-read.js";

/**
 * `omega prompt push|pull`, and `--server` on `omega prompt list|get|diff`: a local prompt store against a Studio server's
 * prompts, over the studio-prompt/1 routes. Every answer carries `protocol: "studio-prompt/1"`, checked before anything is
 * shown. A version is always addressed through its promptId route, because version ids can repeat across scopes.
 */
export const PROMPT_REMOTE_USAGE = [
  "omega prompt push [--prompt-id <id>] [--tag <tag>] [--store <path>] [--dry-run] [--json] [--timeout <s>] --server <url> --token-file <path>",
  "omega prompt pull <promptId> [--tag <tag> | --version <id>] [--store <path>] [--json] [--timeout <s>] [--server <url> --token-file <path>]",
  "omega prompt list --server <url> --token-file <path> [--prompt-id <id>] [--tag <tag>] [--limit <n>] [--timeout <s>] [--json]",
  "omega prompt get <versionId|latest> --prompt-id <id> --server <url> --token-file <path> [--timeout <s>] [--json]",
  "omega prompt diff --prompt-id <id> --from <versionId> --to <versionId> --server <url> --token-file <path> [--timeout <s>] [--json]"
] as const;

export interface PromptRemoteIo {
  readonly stdout: { write(chunk: string): unknown };
  readonly stderr?: { write(chunk: string): unknown };
}

const PROTOCOL = "studio-prompt/1";
const CAP = 1048576;
const DEFAULT_STORE = ".omega/prompts.json";
const TIMEOUT_DEFAULT = 30, TIMEOUT_MAX = 3600;
const LIMIT_MAX = 200, MAX_VERSIONS = 10_000, MAX_PROMPTS = 1000;
/**
 * The server's limits on one version (studio-protocol STUDIO_PROMPT_LIMITS): template 64 KiB, 100 variables, a name, prompt id,
 * label or model of 200 characters, a variable description of 2000, 20 tags of 64 characters, metadata and a variable default of 16 KiB.
 */
const TEMPLATE_MAX_BYTES = 65_536, VARIABLES_MAX = 100, NAME_MAX = 200, ID_MAX = 200, LABEL_MAX = 200, MODEL_MAX = 200;
const DESCRIPTION_MAX = 2000, TAGS_MAX = 20, TAG_TEXT_MAX = 64, METADATA_MAX_BYTES = 16_384;
const TAG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}(?![\s\S])/;
const ROLES = ["system", "developer", "user", "assistant", "template"];
/** The version fields the server may name in a secret_in_prompt refusal. */
const SERVER_FIELDS = ["template", "metadata", "promptId", "name", "label", "model", "variables", "tags"];
const PULL_FIRST = "The server has newer versions; run omega prompt pull first.";
const VERBS = ["push", "pull", "list", "get", "diff"];
const COMMON = ["--server", "--token-file", "--timeout", "--json"];
const OPTIONS: Readonly<Record<string, readonly string[]>> = {
  push: [...COMMON, "--prompt-id", "--tag", "--store", "--dry-run"],
  pull: [...COMMON, "--tag", "--version", "--store"],
  list: [...COMMON, "--prompt-id", "--tag", "--limit"],
  get: [...COMMON, "--prompt-id"],
  diff: [...COMMON, "--prompt-id", "--from", "--to"]
};
const FLAGS = ["--json", "--dry-run"];

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function field(value: unknown, key: string): unknown { return object(value) && Object.hasOwn(value, key) ? ownField(value, key) : undefined; }
function env(key: string): string | undefined { return Object.hasOwn(process.env, key) ? ownField(process.env, key) : undefined; }
function requireValue(ok: unknown, message: string): asserts ok { if (!ok) throw new UsageError(message); }
function printable(value: string): string { return regExpReplace(value, /[\p{C}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, " "); }
function text(value: unknown): value is string { return typeof value === "string" && value.length > 0; }
function optionalText(value: unknown): string | undefined | null { return value === undefined || value === null ? undefined : typeof value === "string" ? value : null; }
function count(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0; }
/** A word a POSIX shell reads back unchanged, else single-quoted. */
function shellWord(value: string): string { return regExpTest(/^[A-Za-z0-9._:@%+,-][A-Za-z0-9._:@%+=,-]*(?![\s\S])/, value) ? value : `'${regExpReplace(value, /'/g, "'\\''")}'`; }
/**
 * A prompt or version id: at most the server's 200 characters, one path segment, minus the dot segments and control characters;
 * a prompt id without leading or trailing spaces, as the server's parseStudioPromptId takes it.
 */
function checkId(value: string | undefined, what: string): string {
  requireValue(value !== undefined && value.length > 0 && value.length <= ID_MAX && value !== "." && value !== ".." && !regExpTest(/[\p{C}\p{Zl}\p{Zp}]/u, value)
    && (what !== "prompt" || value === value.trim()), `Invalid ${what} id: 1 to ${ID_MAX} characters, no control characters${what === "prompt" ? " or padding" : ""}.`);
  try { encodeURIComponent(value); } catch { throw new UsageError(`Invalid ${what} id.`); }
  return value;
}
function checkTag(value: string | undefined): string | undefined {
  requireValue(value === undefined || regExpTest(TAG_PATTERN, value), "--tag must be 1 to 64 lowercase letters, digits, '.', '_' or '-' characters, starting with a letter or digit.");
  return value;
}

/** An answer whose own `protocol` is not studio-prompt/1: after a write, its outcome is unknown. */
class ProtocolMismatch extends RemoteError {}
/** The server holds versions this store lacks, or moved while pushing: stop and tell the reader to pull. */
class NewerOnServer extends RemoteError {}
/** A push would leave a local version and the server's version of it under different ids: stop, push nothing (further). */
class SplitHistory extends RemoteError {}

function checkProtocol(answer: unknown): void {
  if (!object(answer)) throw new RemoteError("Invalid prompt response.");
  if (field(answer, "protocol") !== PROTOCOL) throw new ProtocolMismatch(`The server answered with another protocol, not ${PROTOCOL}.`);
}

/**
 * One version as the server sends it, checked field by field. Its id and fingerprint must be the ones its own content gives
 * (core derives both), so a forged or corrupted answer is refused, and `promptId`, when given, must be the prompt asked for.
 * Returns the known fields only, as the server wrote them (an absent optional field stays absent).
 */
function checkedVersion(value: unknown, promptId: string | undefined, versionId?: string): PromptVersion {
  const bad = () => new RemoteError("Invalid prompt response.");
  const id = field(value, "id"), owner = field(value, "promptId"), version = field(value, "version"), fingerprint = field(value, "fingerprint");
  const name = field(value, "name"), role = field(value, "role"), template = field(value, "template"), variables = field(value, "variables");
  const tags = field(value, "tags"), createdAt = field(value, "createdAt");
  const model = optionalText(field(value, "model")), label = optionalText(field(value, "label")), authorId = optionalText(field(value, "authorId"));
  const previous = optionalText(field(value, "previousVersionId")), metadataRaw = field(value, "metadata");
  const metadata = metadataRaw === undefined || metadataRaw === null ? undefined : metadataRaw;
  if (!(text(id) && text(owner) && count(version) && version >= 1 && text(fingerprint) && text(name) && typeof role === "string" && ROLES.includes(role)
    && typeof template === "string" && Array.isArray(variables) && variables.every(object) && Array.isArray(tags) && tags.every((tag) => typeof tag === "string")
    && text(createdAt) && Number.isFinite(Date.parse(createdAt)) && model !== null && label !== null && authorId !== null && previous !== null
    && (metadata === undefined || object(metadata)))) throw bad();
  if (promptId !== undefined && owner !== promptId) throw new RemoteError("Invalid prompt response: a version belongs to another prompt.");
  if (versionId !== undefined && versionId !== "latest" && id !== versionId) throw new RemoteError("Invalid prompt response: another version than the one asked for.");
  let rebuilt: PromptVersion;
  try {
    rebuilt = createPromptVersion({
      promptId: owner, name, role: role as PromptVersion["role"], template, variables: variables as never, tags: tags as string[],
      ...(model === undefined ? {} : { model }), ...(label === undefined ? {} : { label }), ...(authorId === undefined ? {} : { authorId }),
      ...(previous === undefined ? {} : { previousVersionId: previous }), ...(metadata === undefined ? {} : { metadata: metadata as never })
    }, undefined, { version, createdAt });
  } catch { throw bad(); }
  if (rebuilt.id !== id || rebuilt.fingerprint !== fingerprint) throw new RemoteError("Invalid prompt response: a version's id or fingerprint does not match its content.");
  return {
    // The name as core's createPromptVersion normalizes it (trimmed); the fingerprint and id above were derived from that form.
    id, promptId: owner, version, fingerprint, name: rebuilt.name, role, template, ...(model === undefined ? {} : { model }), variables: rebuilt.variables,
    ...(label === undefined ? {} : { label }), ...(authorId === undefined ? {} : { authorId }), tags: [...rebuilt.tags], createdAt,
    ...(previous === undefined ? {} : { previousVersionId: previous }), ...(metadata === undefined ? {} : { metadata: metadata as never })
  } as unknown as PromptVersion;
}

/** The text in a value that the local pre-check reads: every string, and every key, at any depth. */
function strings(value: unknown, into: string[] = [], depth = 0): string[] {
  if (depth > 32) return into;
  if (typeof value === "string") into.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, into, depth + 1);
  else if (object(value)) for (const key of Object.keys(value)) { into.push(key); strings(field(value, key), into, depth + 1); }
  return into;
}
/**
 * What the local pre-check refuses: core's free-text secret shapes, and core's containsSecretPattern, the pattern set the
 * server's secret_in_prompt check applies.
 */
function secretText(text: string): boolean { return hasSecretShape(text) || containsSecretPattern(text); }

function jsonBytes(value: unknown): number { return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8"); }
/** The first of the server's bounds a local version is outside of, in words naming the field; undefined when it is within all. */
function outOfBounds(version: PromptVersion): string | undefined {
  const optional = (value: string | undefined, max: number) => value !== undefined && (value.trim() === "" || value.length > max);
  if (version.promptId.length > ID_MAX || version.promptId !== version.promptId.trim() || regExpTest(/[\u0000-\u001f\u007f]/, version.promptId)) {
    return `a promptId over ${ID_MAX} characters, padded, or with control characters`;
  }
  if (Buffer.byteLength(version.template, "utf8") > TEMPLATE_MAX_BYTES) return "a template over 64 KiB";
  if (version.name.length > NAME_MAX) return `a name over ${NAME_MAX} characters`;
  if (optional(version.label, LABEL_MAX)) return `a label that is empty or over ${LABEL_MAX} characters`;
  if (optional(version.model, MODEL_MAX)) return `a model that is empty or over ${MODEL_MAX} characters`;
  if (version.tags.length > TAGS_MAX || version.tags.some((tag) => tag.trim() === "" || tag.length > TAG_TEXT_MAX)) {
    return `tags beyond the server's bounds (more than ${TAGS_MAX}, or one empty or over ${TAG_TEXT_MAX} characters)`;
  }
  if (version.metadata !== undefined && jsonBytes(version.metadata) > METADATA_MAX_BYTES) return "metadata over 16 KiB";
  if (version.variables.length > VARIABLES_MAX || version.variables.some((variable) => variable.name.length > NAME_MAX
    || (variable.description !== undefined && variable.description.length > DESCRIPTION_MAX)
    || (variable.defaultValue !== undefined && jsonBytes(variable.defaultValue) > METADATA_MAX_BYTES))) {
    return `variables beyond the server's bounds (more than ${VARIABLES_MAX}, a name over ${NAME_MAX} characters, a description over ${DESCRIPTION_MAX}, or a default over 16 KiB)`;
  }
  return undefined;
}

/** The fields of a local version that hold a secret shape, by name only. */
function secretFields(version: PromptVersion): string[] {
  const flagged: string[] = [];
  const checkId = (value: unknown) => { if (strings(value).some(secretText)) flagged.push("promptId"); };
  checkId(version.promptId);
  const check = (name: string, value: unknown) => { if (strings(value).some(secretText)) flagged.push(name); };
  check("template", version.template);
  check("metadata", version.metadata);
  check("name", version.name);
  check("label", version.label);
  check("model", version.model);
  check("variables", version.variables);
  check("tags", version.tags);
  return flagged;
}

/**
 * `push` and `pull` always talk to a server. `list`, `get` and `diff` do only with an explicit --server or --token-file: an
 * environment pair or a profile's studioServer never turns a plain local read into a remote one.
 */
function remoteRequested(verb: string, args: readonly string[]): boolean {
  return verb === "push" || verb === "pull" || hasRunConnectionFlag(args);
}

/** The next list of the same command, or its description when it cannot be shown whole. */
const REPEAT_MAX = 8192;
function repeatCommand(args: readonly string[]): string {
  const command = `omega prompt ${args.map(shellWord).join(" ")}`;
  return command.length <= REPEAT_MAX && !regExpTest(/[\p{C}\p{Zl}\p{Zp}\p{Bidi_Control}]/u, command) ? command : "the same command";
}

function sortKey(left: { promptId: string; version: number; createdAt: string }, right: { promptId: string; version: number; createdAt: string }): number {
  const prompt = left.promptId.localeCompare(right.promptId);
  if (prompt !== 0) return prompt;
  return left.version !== right.version ? left.version - right.version : left.createdAt.localeCompare(right.createdAt);
}

/** Writes the merged store like the core registry does: a temp file, then a rename, under the registry's own lock. */
async function addToStore(storePath: string, incoming: readonly PromptVersion[]): Promise<{ added: PromptVersion[]; local: PromptVersion[] }> {
  return withFileStoreLock(storePath, "prompt registry", async () => {
    const existing = await new FilePromptRegistry(storePath).listVersions();
    const byId = new Map(existing.map((version) => [version.id, version]));
    const byNumber = new Map(existing.map((version) => [`${version.promptId}\u0000${version.version}`, version]));
    const added: PromptVersion[] = [], local: PromptVersion[] = [];
    for (const version of incoming) {
      const sameId = byId.get(version.id);
      // A version the server sent twice is written once; two versions with one number are a divergence.
      if (added.some((item) => item.id === version.id && item.fingerprint === version.fingerprint)) continue;
      if (added.some((item) => item.promptId === version.promptId && item.version === version.version)) {
        throw new RemoteError(`The server sent two different versions numbered ${version.version} of prompt ${version.promptId}; nothing was written.`);
      }
      if (sameId !== undefined) {
        if (sameId.fingerprint !== version.fingerprint) {
          throw new RemoteError(`Local version ${version.id} of prompt ${version.promptId} has a different fingerprint than the server's; nothing was written.`);
        }
        local.push(version);
        continue;
      }
      if (byNumber.has(`${version.promptId}\u0000${version.version}`)) {
        throw new RemoteError(`Local version ${version.version} of prompt ${version.promptId} differs from the server's version ${version.version}; the histories diverged, nothing was written.`);
      }
      added.push(version);
    }
    if (added.length === 0) return { added, local };
    const merged = [...existing.map((version) => ({ sort: version, json: promptVersionToJson(version) })), ...added.map((version) => ({ sort: version, json: version as unknown as Record<string, unknown> }))]
      .sort((left, right) => sortKey(left.sort, right.sort)).map((entry) => entry.json);
    await mkdir(path.dirname(storePath), { recursive: true });
    const tmpPath = `${storePath}.${process.pid}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify({ version: 1, versions: merged }, null, 2)}\n`, "utf8");
    await replaceFile(tmpPath, storePath);
    return { added, local };
  });
}

interface PushedVersion { readonly id: string; readonly version: number; readonly serverVersionId?: string; readonly created?: boolean; readonly planned?: boolean }
interface PushedPrompt { readonly promptId: string; readonly versions: PushedVersion[]; readonly tag?: { readonly name: string; readonly versionId?: string; readonly planned?: boolean } }
/** One write the server acknowledged, in order: a version it stored (or already held), or a tag it moved. */
type PushedItem =
  | { readonly promptId: string; readonly id: string; readonly version: number; readonly serverVersionId: string; readonly created: boolean }
  | { readonly promptId: string; readonly tag: string; readonly versionId: string };

/** The arguments after `omega prompt`. 0 ok, 1 refused or failed, 2 usage error; undefined: the command is local. */
export async function promptRemoteCommand(args: readonly string[], io: PromptRemoteIo): Promise<number | undefined> {
  const verb = args[0] === "ls" ? "list" : args[0];
  if (verb === undefined || !VERBS.includes(verb) || !remoteRequested(verb, args.slice(1))) return undefined;
  const rest = args.slice(1);
  const stdout = (chunk: string) => { io.stdout.write(chunk); };
  const stderr = (chunk: string) => { (io.stderr ?? process.stderr).write(chunk); };
  let spellings: readonly string[] = [], bearer: RegExp | undefined, bearerAll: RegExp | undefined;
  const redact = (value: string) => bearerAll ? regExpReplace(maskKnownSecretSpellings(value, spellings), bearerAll, "[redacted]") : value;
  const human = (value: string, width = 320) => cutForDisplay(printable(maskForDisplay(redact(value))), width);
  const emit = (out: string) => {
    if (bearer && regExpTest(bearer, out)) throw new RemoteError("Prompt output withheld: it would contain the bearer token.");
    if (Buffer.byteLength(out, "utf8") > CAP) throw new RemoteError("Prompt output exceeds 1 MiB; nothing was written.");
    stdout(out);
  };
  // `sent`: a write's request went out and its answer is not yet checked, so a lost answer leaves it unknown.
  let sent = false, lostHint = "", repeat = "", progress = "", json = false;
  let currentPrompt = "", currentVersion: string | undefined, currentTag: string | undefined;
  const changing = verb === "push";
  // What a push wrote before it stopped, and (once connected) the --json line that reports it.
  const pushed: PushedItem[] = [];
  let jsonFailure: (() => string) | undefined;
  try {
    const allowed = OPTIONS[verb]!;
    const options = new Map<string, string>(), positional: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      if (!arg.startsWith("-")) { positional.push(arg); continue; }
      requireValue(allowed.includes(arg) && !options.has(arg), `Unknown or repeated option ${arg} for omega prompt ${verb}.`);
      const value = FLAGS.includes(arg) ? "true" : rest[++i];
      requireValue(value !== undefined && value.length > 0 && !(value.startsWith("--") && allowed.includes(value)), `Missing value for ${arg}.`);
      options.set(arg, value);
    }
    json = options.has("--json");
    const flagged = options.has("--server") || options.has("--token-file");
    requireValue(!(flagged && options.has("--store") && (verb === "list" || verb === "get" || verb === "diff")), "--store cannot be combined with a server connection.");
    const wantsId = verb === "pull" || verb === "get";
    requireValue(positional.length === (wantsId ? 1 : 0), verb === "pull" ? "omega prompt pull needs one <promptId>."
      : verb === "get" ? "omega prompt get needs one <versionId|latest>." : `omega prompt ${verb} takes no positional argument.`);
    const timeoutText = options.get("--timeout");
    requireValue(timeoutText === undefined || (regExpTest(/^\d{1,4}(?![\s\S])/, timeoutText) && Number(timeoutText) >= 1 && Number(timeoutText) <= TIMEOUT_MAX),
      `--timeout must be a base-10 integer from 1 to ${TIMEOUT_MAX}.`);
    const timeoutMs = (timeoutText === undefined ? TIMEOUT_DEFAULT : Number(timeoutText)) * 1000;
    const tag = checkTag(options.get("--tag"));
    const limitText = options.get("--limit");
    requireValue(limitText === undefined || (regExpTest(/^\d{1,3}(?![\s\S])/, limitText) && Number(limitText) >= 1 && Number(limitText) <= LIMIT_MAX),
      `--limit must be a base-10 integer from 1 to ${LIMIT_MAX}.`);
    const promptOption = options.get("--prompt-id");
    if (promptOption !== undefined) checkId(promptOption, "prompt");
    const storePath = options.get("--store") ?? DEFAULT_STORE;
    let pullId: string | undefined, versionOption: string | undefined, fromId: string | undefined, toId: string | undefined, getId: string | undefined;
    if (verb === "pull") {
      pullId = checkId(positional[0], "prompt");
      versionOption = options.get("--version");
      if (versionOption !== undefined) checkId(versionOption, "version");
      requireValue(!(tag !== undefined && versionOption !== undefined), "Choose one: --tag or --version.");
    }
    if (verb === "get") {
      getId = checkId(positional[0], "version");
      requireValue(promptOption !== undefined, "omega prompt get with a server needs --prompt-id <id>: a version id can repeat across scopes, so it is read through its prompt.");
    }
    if (verb === "diff") {
      requireValue(promptOption !== undefined, "omega prompt diff with a server needs --prompt-id <id>: a version id can repeat across scopes, so it is read through its prompt.");
      requireValue(options.has("--from") && options.has("--to"), "Usage: omega prompt diff --prompt-id <id> --from <versionId> --to <versionId>");
      fromId = checkId(options.get("--from"), "version"); toId = checkId(options.get("--to"), "version");
    }
    // Local input is read and checked before the token is read or any request is made.
    let plan: Array<{ promptId: string; versions: PromptVersion[] }> = [];
    if (verb === "push") {
      const everything = await new FilePromptRegistry(storePath).listVersions(promptOption === undefined ? undefined : { promptId: promptOption });
      const grouped = new Map<string, PromptVersion[]>();
      for (const version of [...everything].sort(sortKey)) grouped.set(version.promptId, [...(grouped.get(version.promptId) ?? []), version]);
      if (promptOption !== undefined && !grouped.has(promptOption)) throw new RemoteError(`No local versions of prompt ${promptOption} in ${storePath}.`);
      if (grouped.size === 0) throw new RemoteError(`No local prompt versions in ${storePath}; nothing to push.`);
      for (const [promptId, versions] of grouped) {
        for (const version of versions) {
          const fields = secretFields(version);
          // A secret-shaped prompt id is never printed, even to name the prompt.
          const named = `prompt ${fields.includes("promptId") ? "(id withheld)" : promptId} version ${version.id} (v${version.version})`;
          const bound = outOfBounds(version);
          requireValue(bound === undefined, `${named} has ${bound}; nothing was sent.`);
          requireValue(fields.length === 0, `${named} holds a secret-shaped value in ${fields.join(", ")}; nothing was sent. Remove it from the local store first.`);
        }
      }
      // The server keeps one of two versions in a row with the same content (created:false) and numbers the next one lower,
      // under another id: refuse such a store before anything is sent.
      for (const [promptId, versions] of grouped) {
        for (let i = 1; i < versions.length; i++) {
          const before = versions[i - 1]!, version = versions[i]!;
          if (version.fingerprint === before.fingerprint) {
            throw new SplitHistory(`Prompt ${promptId}: local versions v${before.version} ${before.id} and v${version.version} ${version.id} have the same content, so the server would store later versions under other ids; nothing was pushed. Remove the repeat from the local store first.`);
          }
        }
      }
      plan = [...grouped].map(([promptId, versions]) => ({ promptId, versions }));
    }
    const envServer = env("OMEGA_RUNS_SERVER"), envFile = env("OMEGA_RUNS_TOKEN_FILE");
    const flagTier: ConnectionTier = { source: "flags", server: options.get("--server"), file: options.get("--token-file") };
    const envTier: ConnectionTier = { source: "environment", server: envServer, file: envFile };
    // A write reads only an explicit flag pair or the environment pair, never the active profile.
    let tiers: ConnectionTier[] = flagged ? [flagTier] : [envTier], profileHomes: Awaited<ReturnType<typeof activeProfileConnection>>["profileHomes"] = [];
    if (!flagged && envServer === undefined && !changing) {
      const profile = activeProfileConnection(envFile === undefined);
      profileHomes = profile.profileHomes;
      const connection = profile.connection;
      tiers = [envTier, { source: "profile", server: connection !== undefined && Object.hasOwn(connection, "studioServer") ? ownField(connection, "studioServer") as string | undefined : undefined,
        file: connection !== undefined && Object.hasOwn(connection, "tokenFile") ? ownField(connection, "tokenFile") as string | undefined : undefined }];
    }
    const { raw, tokenFile, source } = selectPair(tiers, changing, "prompts");
    const url = serverUrl(raw);
    let token: string;
    try { token = (source === "profile" ? await readProfileTokenFile(tokenFile, { profileHomes }) : await readFile(tokenFile, "utf8")).trim(); }
    catch (error) {
      if (error instanceof ProfileTokenFileError) throw new UsageError(error.message);
      if (source !== "profile" && isUnreadableTokenFile(error)) throw new UsageError(unreadableTokenFileMessage(source === "flags" ? "--token-file" : "OMEGA_RUNS_TOKEN_FILE"));
      throw error;
    }
    requireValue(regExpTest(/^[A-Za-z0-9._~+\/-]{20,}=*(?![\s\S])/, token), "Token file must contain one RFC 6750 bearer token of at least 20 characters.");
    spellings = secretValueSpellings([token]);
    bearer = new RegExp(bearerSource(token)); bearerAll = new RegExp(bearer.source, "g");
    const base = regExpReplace(regExpReplace(url.pathname, /\/+$/, ""), /\/studio\/v1$/, "");
    const route = (...segments: string[]) => {
      const target = new URL(url);
      target.search = "";
      target.pathname = `${base}/studio/v1/prompts${segments.map((segment) => `/${encodeURIComponent(segment)}`).join("")}`;
      return target;
    };
    repeat = repeatCommand(args);
    /** Reads one route, checking the protocol. */
    const read = async (target: URL): Promise<unknown> => {
      const answer = await request(target, token, { noun: "Prompt", errorCode: true, timeoutMs });
      checkProtocol(answer);
      return answer;
    };
    /** All versions of a prompt, newest first, one request per page. */
    const readAllVersions = async (promptId: string): Promise<PromptVersion[]> => {
      const versions: PromptVersion[] = [], seen = new Set<string>();
      let cursor: string | undefined;
      for (;;) {
        const target = route(promptId, "versions");
        target.searchParams.set("limit", String(LIMIT_MAX));
        if (cursor !== undefined) target.searchParams.set("cursor", cursor);
        const page = await read(target);
        const items = field(page, "items"), next = field(page, "nextCursor");
        if (!(Array.isArray(items) && items.length <= LIMIT_MAX && (next === null || text(next)))) throw new RemoteError("Invalid prompt response.");
        for (const item of items) versions.push(checkedVersion(item, promptId));
        if (next === null) return versions;
        if (versions.length >= MAX_VERSIONS) throw new RemoteError(`Stopped after ${MAX_VERSIONS} versions with more on the server; nothing was written.`);
        if (seen.has(next)) throw new RemoteError("Invalid prompt response: the server repeated a page cursor.");
        seen.add(next); cursor = next;
      }
    };
    const readVersion = async (promptId: string, versionId: string): Promise<PromptVersion> =>
      checkedVersion(field(await read(route(promptId, "versions", versionId)), "version"), promptId, versionId);
    const multiline = (value: string) => value.split("\n").map((line) => human(line, 4000)).join("\n");
    const versionLine = (version: PromptVersion) => human(`${version.id} v${version.version} ${version.promptId} ${version.name}`);
    currentPrompt = pullId ?? promptOption ?? "";
    const keyFor = (kind: string, ...parts: string[]) => `omega-prompt-${kind}-${parts.join("-")}`;

    if (verb === "list") {
      if (promptOption === undefined) {
        const target = route();
        if (tag !== undefined) target.searchParams.set("tag", tag);
        if (limitText !== undefined) target.searchParams.set("limit", limitText);
        const answer = await read(target);
        const items = field(answer, "items"), next = field(answer, "nextCursor");
        if (!(Array.isArray(items) && items.length <= MAX_PROMPTS && (next === null || text(next))
          && items.every((item) => text(field(item, "promptId")) && text(field(item, "latestVersionId")) && count(field(item, "latestVersion"))))) throw new RemoteError("Invalid prompt response.");
        if (json) emit(jsonLine({ store: raw, items, nextCursor: next }, token, redact));
        else {
          let out = items.length === 0 ? `(no prompts in ${human(raw)})\n` : "";
          for (const item of items) {
            const tags = field(item, "tags"), names = object(tags) ? Object.keys(tags) : [], updated = field(item, "updatedAt");
            out += `${human(`${field(item, "promptId")}  v${field(item, "latestVersion")}  ${field(item, "latestVersionId")}  ${typeof field(item, "name") === "string" ? field(item, "name") : "-"}${names.length > 0 ? `  tags: ${names.join(",")}` : ""}${typeof updated === "string" ? `  updated ${updated}` : ""}`)}\n`;
          }
          if (next !== null) out += "More prompts are available on the server; this command shows the returned page.\n";
          emit(out);
        }
        return 0;
      }
      let versions: PromptVersion[], next: unknown = null;
      if (tag !== undefined) {
        currentTag = tag;
        versions = [checkedVersion(field(await read(route(promptOption, "tags", tag)), "version"), promptOption)];
      } else {
        const target = route(promptOption, "versions");
        if (limitText !== undefined) target.searchParams.set("limit", limitText);
        const page = await read(target);
        const items = field(page, "items"); next = field(page, "nextCursor");
        if (!(Array.isArray(items) && items.length <= MAX_VERSIONS && (next === null || text(next)))) throw new RemoteError("Invalid prompt response.");
        versions = items.map((item) => checkedVersion(item, promptOption));
      }
      if (json) emit(jsonLine({ store: raw, items: versions.map(promptVersionToJson), nextCursor: next }, token, redact));
      else {
        let out = versions.length === 0 ? `(no versions of ${human(promptOption)})\n` : "";
        for (const version of versions) out += `${versionLine(version)}\n`;
        if (next !== null) out += "More versions are available on the server; this command shows the returned page.\n";
        emit(out);
      }
      return 0;
    }
    if (verb === "get") {
      currentVersion = getId;
      const version = await readVersion(promptOption!, getId!);
      if (json) emit(jsonLine({ store: raw, version: promptVersionToJson(version) }, token, redact));
      else emit(`${human(`${version.id} v${version.version} ${version.promptId}`)}\n${multiline(version.template)}\n`);
      return 0;
    }
    if (verb === "diff") {
      currentVersion = fromId;
      const from = await readVersion(promptOption!, fromId!);
      currentVersion = toId;
      const to = await readVersion(promptOption!, toId!);
      const diff = diffPromptVersions(from, to);
      if (json) emit(jsonLine({ store: raw, diff: promptVersionDiffToJson(diff) }, token, redact));
      else emit([`prompt diff ${diff.changed ? "changed" : "unchanged"} (${diff.changes.length} changes)`, ...diff.changes.map((change) => `${change.status} ${change.path}`)]
        .map((line) => human(line)).join("\n") + "\n");
      return 0;
    }
    if (verb === "pull") {
      let versions: PromptVersion[];
      if (tag !== undefined) { currentTag = tag; versions = [checkedVersion(field(await read(route(pullId!, "tags", tag)), "version"), pullId)]; }
      else if (versionOption !== undefined) { currentVersion = versionOption; versions = [await readVersion(pullId!, versionOption)]; }
      else versions = await readAllVersions(pullId!);
      if (versions.length === 0) throw new RemoteError(`Prompt ${pullId} has no versions on the server; nothing was written.`);
      versions.sort(sortKey);
      const { added, local } = await addToStore(storePath, versions);
      if (json) emit(jsonLine({ server: raw, store: storePath, promptId: pullId, pulled: added.map((version) => version.id), alreadyLocal: local.map((version) => version.id) }, token, redact));
      else emit(`${human(`pulled ${added.length} version${added.length === 1 ? "" : "s"} of ${pullId} into ${storePath}${local.length > 0 ? `; ${local.length} already local` : ""}`)}\n`);
      return 0;
    }
    // push
    const dry = options.has("--dry-run");
    const results: PushedPrompt[] = [];
    const say = (line: string) => { progress += `${human(line)}\n`; };
    jsonFailure = () => jsonLine({ server: raw, store: storePath, dryRun: dry, complete: false, pushed }, token, redact);
    // Every prompt's latest is read and checked before the first write, so a refusal of any prompt pushes nothing at all.
    const steps: Array<{ promptId: string; latest: PromptVersion | undefined; fresh: PromptVersion[] }> = [];
    for (const { promptId, versions } of plan) {
      currentPrompt = promptId; currentVersion = undefined; currentTag = undefined;
      // The server's latest for this prompt: an unknown prompt has none.
      let latest: PromptVersion | undefined;
      try { latest = checkedVersion(field(await read(route(promptId, "versions", "latest")), "version"), promptId); }
      catch (error) {
        if (!(error instanceof RemoteStatusError && error.status === 404 && (error.code === "prompt_not_found" || error.code === "version_not_found"))) throw error;
      }
      let at = -1;
      if (latest !== undefined) {
        at = versions.findIndex((version) => version.id === latest!.id);
        if (at < 0) throw new NewerOnServer(`The server's latest version of ${promptId} is ${latest.id}.`);
      }
      const fresh = versions.slice(at + 1);
      // The server numbers each pushed version one after its latest, and a version's id follows from its number: a local
      // version at another number would be stored under another id.
      const base = latest?.version ?? 0;
      for (const [index, version] of fresh.entries()) {
        if (version.version === base + 1 + index) continue;
        const after = index === 0 ? latest : fresh[index - 1];
        throw new SplitHistory(`Prompt ${promptId}: local version v${version.version} ${version.id} follows ${after === undefined ? "no version on the server" : `v${after.version} ${after.id}`}, so the server would store it as v${base + 1 + index} under another id. The local numbering has a gap; nothing was pushed.`);
      }
      steps.push({ promptId, latest, fresh });
    }
    // The tag key changes on every run: a keyed PUT replays its first answer for 24 hours, so a fixed key would leave a tag
    // that someone else moved since where they put it.
    const run = randomBytes(6).toString("hex");
    for (const [index, { promptId, latest, fresh }] of steps.entries()) {
      currentPrompt = promptId; currentVersion = undefined; currentTag = undefined;
      const entry: PushedPrompt = { promptId, versions: [] };
      let previous = latest?.id, last = latest?.id;
      if (fresh.length === 0) say(`${promptId}: already on the server (v${latest!.version} ${latest!.id})`);
      for (const version of fresh) {
        currentVersion = version.id;
        const written = promptVersionToJson(version);
        if (dry) {
          say(`would push ${promptId} v${version.version} ${version.id} (previous ${previous ?? "none"})`);
          entry.versions.push({ id: version.id, version: version.version, planned: true });
          previous = version.id; last = version.id;
          continue;
        }
        const body = JSON.stringify({
          name: written.name, role: written.role, template: written.template, ...(written.model === undefined ? {} : { model: written.model }), variables: written.variables,
          ...(written.label === undefined ? {} : { label: written.label }), tags: written.tags, ...(written.metadata === undefined ? {} : { metadata: written.metadata }),
          previousVersionId: previous ?? null
        });
        const key = keyFor("push", version.id);
        lostHint = `The server's answer for ${promptId} version ${version.id} was lost, so it may have been applied (Idempotency-Key ${key}). `
          + "Running the same push again reads the server's latest first, so a version already there is not sent twice.";
        sent = true;
        let answer: unknown;
        try { answer = await request(route(promptId, "versions"), token, { noun: "Prompt", errorCode: true, timeoutMs, body, respondAsync: false, acceptStatus: 201, idempotencyKey: key, errorMessage: true }); }
        catch (error) {
          if (error instanceof RemoteStatusError && error.status === 409 && error.code === "version_conflict") {
            sent = false;
            let newest = "";
            try { const conflict = checkedVersion(field(await read(route(promptId, "versions", "latest")), "version"), promptId); newest = conflict.id; } catch { newest = ""; }
            throw new NewerOnServer(newest === "" ? `The server has a newer latest version of ${promptId}.` : `The server's latest version of ${promptId} is ${newest}.`);
          }
          throw error;
        }
        checkProtocol(answer);
        const stored = checkedVersion(field(answer, "version"), promptId), created = field(answer, "created");
        // The answer must describe the content that was sent: an unrelated version is no acknowledgement.
        if (typeof created !== "boolean" || stored.fingerprint !== version.fingerprint) throw new ProtocolMismatch("Invalid prompt response: it does not describe the version that was sent.");
        sent = false;
        // The server's version must be the local one, id and number: under another id, every later push and pull would disagree.
        if (stored.id !== version.id || stored.version !== version.version) {
          if (created) {
            pushed.push({ promptId, id: version.id, version: version.version, serverVersionId: stored.id, created });
            say(`${promptId}: pushed v${version.version} ${version.id}, stored as v${stored.version} ${stored.id}`);
          }
          throw new SplitHistory(`The server stored prompt ${promptId} v${version.version} ${version.id} as v${stored.version} ${stored.id}; the local and server ids split, so nothing further was pushed.`);
        }
        pushed.push({ promptId, id: version.id, version: version.version, serverVersionId: stored.id, created });
        entry.versions.push({ id: version.id, version: version.version, serverVersionId: stored.id, created });
        say(created ? `${promptId}: pushed v${version.version} ${version.id} as ${stored.id}` : `${promptId}: v${version.version} ${version.id} already on the server (${stored.id})`);
        previous = stored.id; last = stored.id;
      }
      if (tag !== undefined && last !== undefined) {
        currentTag = tag;
        if (dry) { say(`would move tag ${tag} on ${promptId} to ${last}`); results.push({ ...entry, tag: { name: tag, planned: true } }); continue; }
        // Per run (its random part), per prompt (its place in this push) and per tag; well under the server's 255 characters.
        const key = keyFor("tag", run, String(index), tag);
        currentVersion = last;
        lostHint = `The server's answer for moving tag ${tag} on ${promptId} was lost, so it may have been applied (Idempotency-Key ${key}). Running the same push again moves it to the same version.`;
        sent = true;
        const answer = await request(route(promptId, "tags", tag), token, { noun: "Prompt", errorCode: true, timeoutMs, method: "PUT", body: JSON.stringify({ versionId: last }), idempotencyKey: key });
        checkProtocol(answer);
        if (field(answer, "tag") !== tag || field(answer, "versionId") !== last) throw new ProtocolMismatch("Invalid prompt response.");
        sent = false;
        pushed.push({ promptId, tag, versionId: last });
        say(`${promptId}: tag ${tag} -> ${last}`);
        results.push({ ...entry, tag: { name: tag, versionId: last } });
      } else results.push(entry);
    }
    if (json) emit(jsonLine({ server: raw, store: storePath, dryRun: dry, complete: true, prompts: results, pushed }, token, redact));
    else emit(progress);
    return 0;
  } catch (error) {
    // A 422 secret_in_prompt that names promptId makes the prompt id itself a secret: from here on no output line, progress
    // line or --json value carries it, only the words "the prompt id".
    const withheldId = error instanceof RemoteStatusError && error.status === 422 && error.code === "secret_in_prompt" && currentPrompt !== ""
      && regExpTest(/(?<![A-Za-z])promptId(?![A-Za-z])/, error.serverMessage ?? "") ? currentPrompt : undefined;
    const scrub = (value: string) => withheldId === undefined ? value : splitLiteral(value, withheldId).join("the prompt id");
    const line = (value: string, width = 320) => human(scrub(value), width);
    if (error instanceof UsageError) { stderr(`error: ${line(error.message)}\n`); return 2; }
    // What a push finished before it stopped is a fact the reader needs: its progress lines, or with --json its pushed array.
    const further = changing && pushed.length > 0;
    if (progress !== "" && !json) { try { emit(scrub(progress)); } catch { /* withheld output is not shown */ } }
    if (further && json && jsonFailure !== undefined) {
      if (withheldId !== undefined) {
        for (const [index, item] of pushed.entries()) if (item.promptId === withheldId) pushed[index] = { ...item, promptId: "the prompt id" };
      }
      try {
        const out = jsonFailure();
        // A value the structure above does not reach (a path holding the id) withholds the line rather than print it.
        if (withheldId === undefined || !out.includes(withheldId)) emit(out);
      } catch { /* withheld output is not shown */ }
    }
    const unchanged = further ? "nothing further was pushed" : "nothing was changed";
    if (error instanceof NewerOnServer) { stderr(`error: ${line(error.message)}${further ? " Nothing further was pushed." : ""}\n${line(PULL_FIRST)}\n`); return 1; }
    if (error instanceof RemoteStatusError && error.status >= 300 && error.status < 500 && !(changing && sent && error.status === 409 && regExpTest(/^idempotency_/, error.code ?? ""))) {
      const code = error.code, status = error.status;
      const named = currentTag !== undefined ? `tag ${currentTag} on prompt ${currentPrompt}` : currentVersion !== undefined ? `version ${currentVersion} of prompt ${currentPrompt}` : `prompt ${currentPrompt}`;
      let message: string;
      if (status === 404 && code === "prompt_not_found") message = `No prompt ${currentPrompt} on the server.`;
      // The server answers a tag read with no such pointer as version_not_found; on push's tag move it means the version is missing.
      else if (status === 404 && code === "version_not_found") {
        message = currentTag !== undefined && !changing ? `No tag ${currentTag} on prompt ${currentPrompt}.`
          : currentVersion !== undefined ? `No version ${currentVersion} of prompt ${currentPrompt} on the server.` : `No such version of prompt ${currentPrompt} on the server.`;
      }
      else if (status === 404 && code === "tag_not_found") message = `No tag ${currentTag ?? ""} on prompt ${currentPrompt}.`;
      else if (status === 404) message = `The server has no ${named}, or no prompt routes (HTTP 404).`;
      else if (status === 403 && code === "actor_required") message = "This server did not accept your identity for prompt changes (HTTP 403, actor_required).";
      else if (status === 413) message = `The server refused ${named}: it is too large (HTTP 413${code === undefined ? "" : `, ${code}`}); ${unchanged}.`;
      else if (status === 422 && code === "secret_in_prompt") {
        // The server names the field in its own words; only a known field name is repeated, never any other text of its answer.
        const named422 = SERVER_FIELDS.filter((name) => regExpTest(new RegExp(`(?<![A-Za-z])${name}(?![A-Za-z])`), error.serverMessage ?? ""));
        message = `The server refused ${withheldId === undefined ? `prompt ${currentPrompt}` : "the prompt id"}${currentVersion === undefined ? "" : ` (version ${currentVersion})`}:${named422.length === 0 ? "a field" : `field ${named422.join(", ")}`} holds a secret-shaped value (HTTP 422, secret_in_prompt); nothing further was pushed.`;
      }
      else if (status >= 300 && status < 400) message = error.message;
      else message = `The server refused the request (HTTP ${status}${code === undefined ? "" : `, ${code}`})${changing ? `; ${unchanged}` : ""}.`;
      // After any refusal once something was pushed, every branch says so.
      if (further && !message.includes("nothing further was pushed")) message += " Nothing further was pushed.";
      stderr(`error: ${line(message)}\n`);
      return 1;
    }
    if (changing && sent) {
      stderr(`error: ${line(lostHint)}\n`);
      if (error instanceof ProtocolMismatch || (error instanceof RemoteError && !(error instanceof RemoteStatusError))) stderr(`note: ${line(error.message)}\n`);
      stderr(`next: ${line(repeat, REPEAT_MAX + 512)}\n`);
      return 1;
    }
    if (error instanceof RemoteError && !(error instanceof RemoteStatusError && error.status >= 500)) { stderr(`error: ${line(error.message)}\n`); return 1; }
    stderr(`error: ${line(error instanceof RemoteStatusError ? `The server answered HTTP ${error.status}.` : "Prompt request failed, timed out, or returned invalid JSON; check the connection and token file.")}\n`);
    return 1;
  }
}
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { replaceFile } from "./replace-file.js";
