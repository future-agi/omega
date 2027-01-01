/**
 * What the agent of an editor session may change, and the gate each such call passes before it runs.
 *
 * The tools are Omega's own (`file_write`, `edit_file`, `file_delete`, `shell`, `write_todos`), in a closed list: a tool
 * that core gains later is not offered to editors by itself. A call runs only after the person said yes to a card that shows
 * what it does, and only as the card showed it:
 *  - the files that the reading tools refuse are refused here too, and nobody is asked about them;
 *  - what the sandbox would refuse is refused before the question, not after it;
 *  - the mode is read again after the answer, and a file that changed while the card was open is not written over;
 *  - anything but a yes to an answer that was offered is a no: a closed card, no answer in time, an unknown answer.
 *
 * What is asked follows the mode of the session, as in the terminal chat: Ask and Plan change nothing, Agent asks about each
 * change, Auto-edit writes files without a question, Full access asks about almost nothing. An editor keeps no record of
 * folders the person trusts, so Agent and Auto-edit ask about a command as the terminal chat does in a folder without that
 * record: about each one, whatever it does.
 */
import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyFileEdits,
  classifyHardenedCommandRisk,
  createBaselineBashTools,
  createCorePersonalTools,
  createTodoListTool,
  LocalSandbox,
  resolveShellForTarget,
  screenToolResultSecrets,
  shellExecutableForSandbox,
  type JsonObject,
  type JsonValue,
  type Message,
  type Sandbox,
  type SandboxShellConfinementMode,
  type ToolCall,
  type ToolDefinition,
  type ToolRegistry,
  type ToolResult,
} from "@omega/core";
import type {
  AcpPermissionOption,
  AcpPromptContext,
  AcpSessionMode,
  AcpToolCallContent,
  AcpToolLocation,
} from "./acp-server.js";

const ACTION_TOOL_NAMES = ["file_write", "edit_file", "file_delete", "shell"] as const;
const PLAN_TOOL_NAME = "write_todos";
const ACTIONS: ReadonlySet<string> = new Set(ACTION_TOOL_NAMES);

/** The programs the terminal chat refuses too. `rm` is asked about instead where the system holds a command in the folder. */
const DENIED_COMMANDS = ["rm", "sudo", "shutdown", "reboot", "mkfs", "dd"];
/** A card shows a change whole or not at all: over this size nobody could read it, so nobody is asked. */
const MAX_SHOWN_BYTES = 1024 * 1024;
/** A folder with more entries than this is not looked through before it is deleted, so it is not deleted. */
const MAX_DELETED_ENTRIES = 200_000;
/** What the tool results of one prompt may hold before the oldest are left out, and what stays then. */
const MAX_TOOL_RESULT_CHARS = 400_000;
const KEPT_TOOL_RESULT_CHARS = 240_000;

/** One call as the host's rules see it. `mode` is the mode of the session at that moment. */
export interface AcpToolPolicyCall {
  readonly toolName: string;
  readonly arguments: JsonObject;
  readonly cwd: string;
  readonly mode: AcpSessionMode;
}

/** `allow`: the rules say nothing against it, and the session's mode decides. `ask`: the person is asked in every mode. */
export interface AcpToolRuling {
  readonly decision: "allow" | "ask" | "deny";
  readonly reason?: string;
}

/** The host's own rules, a company's managed settings for example, asked before every call of a tool. */
export type AcpToolPolicy = (call: AcpToolPolicyCall) => AcpToolRuling | Promise<AcpToolRuling>;

type AcpToolKind = "read" | "edit" | "delete" | "execute" | "search" | "think" | "other";

/** How a call is shown in the editor. */
export interface AcpToolCard {
  readonly title: string;
  readonly kind: AcpToolKind;
  readonly locations?: readonly AcpToolLocation[];
}

interface PreparedCall extends AcpToolCard {
  /** The change itself: a diff, or the whole command. */
  readonly content?: readonly AcpToolCallContent[];
  /** What a yes for the whole session covers; absent where each call is asked about anew. */
  readonly grant?: { readonly key: string; readonly name: string };
  /** Asked about in Full access too: a command that deletes, and a line that could not be read to its end. */
  readonly everyTime?: boolean;
  /** Whether the files are still as the card shows them. */
  readonly holds?: () => Promise<boolean>;
}

type Prepared = PreparedCall | (AcpToolCard & { readonly refusal: string });

const own = (value: unknown, key: PropertyKey): unknown =>
  value !== null && typeof value === "object" && Object.hasOwn(value, key)
    ? Reflect.get(value, key)
    : undefined;

const ownString = (value: unknown, key: PropertyKey): string | undefined => {
  const found = own(value, key);
  return typeof found === "string" ? found : undefined;
};

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const isMissing = (error: unknown): boolean =>
  ["ENOENT", "ENOTDIR"].includes(String(own(error, "code")));

/** Characters that hide or reorder what stands around them, written out, so a card cannot say less than what runs. */
function visible(text: string): string {
  return text.replace(
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/gu,
    (character) => `\\u{${character.codePointAt(0)!.toString(16)}}`,
  );
}

const oneLine = (text: string): string => {
  const line = visible(text).split("\n").join(" ⏎ ");
  return line.length <= 200 ? line : `${line.slice(0, 199)}…`;
};

const textContent = (text: string): AcpToolCallContent => ({
  type: "content",
  content: { type: "text", text },
});

/**
 * Whether a company's settings for Omega lie on this computer. Only that counts here: the rules in them are the host's to
 * read ({@link AcpToolPolicy}). A place that cannot be looked at counts as one that holds them.
 */
function managedSettingsPresent(env: Readonly<Record<string, string | undefined>>): boolean {
  const system =
    process.platform === "darwin"
      ? "/Library/Application Support/Omega/managed-settings.json"
      : process.platform === "win32"
        ? path.join(
            ownString(env, "ProgramData")?.trim() || "C:\\ProgramData",
            "Omega",
            "managed-settings.json",
          )
        : "/etc/omega/managed-settings.json";
  const named = ["OMEGA_MANAGED_SETTINGS_PATH", "OMEGA_MANAGED_POLICY_CACHE_PATH"]
    .map((name) => ownString(env, name)?.trim() ?? "")
    .filter((file) => file !== "");
  return [system, ...named].some((file) => {
    try {
      lstatSync(path.resolve(file));
      return true;
    } catch (error) {
      return !isMissing(error);
    }
  });
}

/** The confinement of commands, as the terminal chat reads it: a word it does not know is the strict one. */
function shellConfinement(
  env: Readonly<Record<string, string | undefined>>,
): SandboxShellConfinementMode {
  const word = ownString(env, "OMEGA_SHELL_CONFINEMENT")?.trim().toLowerCase() ?? "";
  if (word === "") return "auto";
  return word === "off" || word === "auto" ? word : "required";
}

/** Folders whose files an editor, a hook or another agent acts on by itself, at any depth. */
const ACTED_ON_FOLDERS = new Set([
  ".vscode",
  ".cursor",
  ".windsurf",
  ".idea",
  ".zed",
  ".fleet",
  ".devcontainer",
  ".husky",
  ".claude",
]);
/** What a shell or a login reads by itself, below the home folder. */
const HOME_START_FILES =
  /^(?:\.(?:bashrc|bash_profile|bash_login|bash_logout|bash_aliases|profile|zshrc|zshenv|zprofile|zlogin|zlogout|xprofile|xinitrc|xsession)$|\.config\/(?:fish|zsh|powershell|autostart|systemd|environment\.d)\/|\.local\/share\/systemd\/|library\/launchagents\/|documents\/(?:windows)?powershell\/|appdata\/roaming\/microsoft\/windows\/start menu\/programs\/startup\/)/u;

/**
 * Whether writing the file starts something later without anybody asking for it: a task of the editor, a git hook, the start
 * of a shell. A yes for the whole session does not cover such a file.
 */
function startsSomething(root: string, relative: string): boolean {
  const segments = relative.replace(/\\/gu, "/").toLowerCase().split("/");
  const name = segments.at(-1) ?? "";
  if (segments.some((segment) => ACTED_ON_FOLDERS.has(segment))) return true;
  if (name === ".mcp.json" || name.endsWith(".code-workspace")) return true;
  const inHome = path.relative(os.homedir(), path.join(root, relative)).replace(/\\/gu, "/");
  return HOME_START_FILES.test(inHome.toLowerCase());
}

interface FileState {
  readonly print: string;
  /** Absent for a file that is not UTF-8 text or is too large to show. */
  readonly text?: string;
}

const NO_FILE: FileState = { print: "none" };

/** The file at a path of {@link AcpActionsOptions.guard}, on which every link is already resolved. */
async function lookAt(sandbox: Sandbox, root: string, file: string): Promise<FileState> {
  if (lstatSync(path.join(root, file), { throwIfNoEntry: false }) === undefined) return NO_FILE;
  const bytes = await sandbox.readFileBytes!(file, MAX_SHOWN_BYTES + 1);
  const print = createHash("sha256").update(bytes).digest("hex");
  if (bytes.byteLength > MAX_SHOWN_BYTES) return { print };
  try {
    return {
      print,
      text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    };
  } catch {
    return { print };
  }
}

/** The hunks of an `edit_file` call, in either of the two shapes the tool takes. */
function editsOf(input: JsonObject): { oldString: string; newString: string; replaceAll?: true }[] {
  const batch = own(input, "edits");
  const rows = Array.isArray(batch) && batch.length > 0 ? batch : [input];
  return rows.flatMap((row) => {
    const oldString = ownString(row, "oldString");
    const newString = ownString(row, "newString");
    if (oldString === undefined || oldString === "" || newString === undefined) return [];
    return [
      { oldString, newString, ...(own(row, "replaceAll") === true ? { replaceAll: true } : {}) },
    ];
  });
}

/** A shell result as a person reads it. */
function shellText(content: JsonValue): string {
  const exitCode = own(content, "exitCode");
  return [
    ownString(content, "stdout")?.trimEnd() ?? "",
    ownString(content, "stderr")?.trimEnd() ?? "",
    own(content, "timedOut") === true ? "(stopped: it ran out of time)" : "",
    typeof exitCode === "number" && exitCode !== 0 ? `(exit code ${exitCode})` : "",
  ]
    .filter((part) => part !== "")
    .join("\n");
}

/** A tool can end without an exception and still say that it did nothing, and a command can fail. */
function didWork(name: string, result: ToolResult): boolean {
  if (!result.ok || own(result.content, "ok") === false) return false;
  const exitCode = own(result.content, "exitCode");
  return name !== "shell" || exitCode === undefined || exitCode === 0;
}

/** Leaves the oldest tool results out of a long turn, so that its next request still fits the model. */
export function shortenOldToolResults(messages: Message[]): void {
  const results = messages.flatMap((message, index) =>
    message.role === "tool" && typeof message.content === "string"
      ? [{ index, message, chars: message.content.length }]
      : [],
  );
  let chars = results.reduce((sum, { chars: one }) => sum + one, 0);
  if (chars <= MAX_TOOL_RESULT_CHARS) return;
  const left = "[Left out to save room. Call the tool again if you still need this result.]";
  for (const { index, message, chars: one } of results.slice(0, -1)) {
    if (chars <= KEPT_TOOL_RESULT_CHARS) return;
    if (one <= left.length) continue;
    messages[index] = { ...message, content: left };
    chars -= one - left.length;
  }
}

export interface AcpActionsOptions {
  readonly ctx: AcpPromptContext;
  /** The open folder, with every link resolved. */
  readonly root: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forbiddenPaths: readonly string[];
  /** The path guard of the reading tools: the canonical path inside the folder, or a refusal. */
  readonly guard: (input: string) => Promise<string>;
  /** The same rules by name alone, for a path that is not followed. */
  readonly isProtected: (relative: string) => boolean;
  readonly readSandbox: Sandbox;
  readonly readToolNames: readonly string[];
  readonly describeRead: (name: string, input: JsonObject) => AcpToolCard;
  readonly registry: ToolRegistry;
  readonly toolPolicy?: AcpToolPolicy | undefined;
  /** What the person allowed for the rest of this session. */
  readonly grants: Set<string>;
}

/** Runs one call in the sandbox it is given; the host's one place where a tool of the model starts. */
export type AcpToolExecutor = (input: JsonObject, sandbox: Sandbox) => Promise<ToolResult>;

/** The tools of one prompt, what they may do in the session's mode, and the questions before they do it. */
export class AcpActions {
  private readonly options: AcpActionsOptions;
  private readonly local: LocalSandbox;
  private readonly sandbox: Sandbox;
  private readonly tools: ReadonlyMap<string, ToolDefinition>;
  /** A company's settings that this server was given no rules from: then it only reads. */
  private readonly lacksRules: boolean;

  constructor(options: AcpActionsOptions) {
    this.options = options;
    this.lacksRules = options.toolPolicy === undefined && managedSettingsPresent(options.env);
    this.local = new LocalSandbox({
      mode: "local",
      root: options.root,
      inheritEnv: false,
      // `git status` would refresh .git/index otherwise; `omega permissions trust-directory` refuses under the marker.
      env: { GIT_OPTIONAL_LOCKS: "0", OMEGA_TOOL_CALL: "omega acp" },
      commandDenylist: [...DENIED_COMMANDS],
      confinedDeletePrograms: ["rm"],
      confineShell: shellConfinement(options.env),
      antiLeak: {
        forbiddenPaths: [...options.forbiddenPaths],
        forbiddenNames: [".ssh"],
        readOnlyNames: [".git"],
        commandMutationMetadataOnlyPaths: [".git/objects", ".omega"],
      },
    });
    this.sandbox = this.guardedSandbox();
    const available = new Map(
      [
        ...createCorePersonalTools(),
        ...createBaselineBashTools({ cwd: ".", allowNetwork: false }),
        createTodoListTool({ toolName: PLAN_TOOL_NAME }),
      ].map((tool) => [String(tool.name), tool]),
    );
    this.tools = new Map(
      [...ACTION_TOOL_NAMES, PLAN_TOOL_NAME].map((name) => {
        const tool = available.get(name);
        if (tool === undefined) throw new Error(`Omega has no tool called ${name}.`);
        options.registry.register(tool);
        return [name, tool];
      }),
    );
  }

  /** The mode that counts now: the person can change it while the model works. */
  get mode(): AcpSessionMode {
    return this.lacksRules ? "read-only" : this.options.ctx.session.mode;
  }

  /** The tools the model is offered in the present mode. */
  toolNames(): string[] {
    const reads = [...this.options.readToolNames];
    if (this.mode === "read-only") return reads;
    if (this.mode === "plan") return [...reads, PLAN_TOOL_NAME];
    return [...reads, ...ACTION_TOOL_NAMES, PLAN_TOOL_NAME];
  }

  /** What the instructions of the model say about the present mode. */
  instructions(): string {
    if (this.lacksRules)
      return "This computer has company settings for Omega that this server cannot apply, so here you can only read: inspect and search workspace files, and never claim to edit, delete, or execute anything.";
    if (this.mode === "read-only")
      return "The person chose a mode in which you only read: inspect and search workspace files to answer, and never claim to edit, delete, or execute anything.";
    if (this.mode === "plan")
      return `The person wants a plan, not the change: inspect and search workspace files, say what you would change and why, and keep the steps in ${PLAN_TOOL_NAME}. You cannot edit, delete, or execute anything, so never claim that you did.`;
    return [
      "You can read and edit the files of the workspace and run commands in it.",
      "Change a file that exists with edit_file and write a new one with file_write, not through the shell.",
      this.mode === "full-access"
        ? "The person lets you work without questions, so change only what the task needs."
        : `The editor asks the person before ${this.mode === "auto-edit" ? "a command runs or a file is deleted; edits are written at once" : "a change or a command runs"}. When they say no, do not try to reach the same thing in another way: say what is missing, or ask.`,
      `For a task of several steps keep the steps in ${PLAN_TOOL_NAME}. Say that something is done or works only when a tool result shows it.`,
    ].join(" ");
  }

  /** Runs one call of the model, or refuses it, and shows both in the editor. */
  async run(call: ToolCall, execute: AcpToolExecutor): Promise<ToolResult> {
    const { ctx } = this.options;
    const name = String(call.name);
    const args: unknown = call.arguments;
    const input =
      args !== null && typeof args === "object" && !Array.isArray(args) ? (args as JsonObject) : {};
    const unusable = this.unusable(call, input);
    const prepared: Prepared =
      unusable === undefined
        ? await this.prepare(name, input)
        : this.refused(name, input, unusable);
    const { title, kind, locations } = prepared;
    const place = locations !== undefined ? { locations } : {};
    // The plan has a view of its own in every editor; a line for each change of it would only repeat it.
    const isPlan = name === PLAN_TOOL_NAME && !("refusal" in prepared);
    const asksOrActs = ACTIONS.has(name) && !("refusal" in prepared);
    if (!isPlan)
      ctx.emitUpdate({
        sessionUpdate: "tool_call",
        toolCallId: call.id,
        title,
        kind,
        status: asksOrActs ? "pending" : "in_progress",
        rawInput: input,
        ...place,
      });

    const refusal =
      "refusal" in prepared ? prepared.refusal : await this.settle(call.id, name, input, prepared);
    if (asksOrActs && refusal === undefined)
      ctx.emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: call.id,
        status: "in_progress",
      });
    const result: ToolResult =
      refusal === undefined
        ? await this.execute(name, input, execute)
        : { id: call.id, name: call.name, ok: false, content: null, error: refusal };

    if (isPlan) {
      if (result.ok) this.showPlan(input);
      return result;
    }
    const worked = didWork(name, result);
    const change =
      worked && "content" in prepared && kind === "edit" ? prepared.content : undefined;
    const said = result.ok
      ? name === "shell"
        ? shellText(result.content)
        : typeof result.content === "string"
          ? result.content
          : JSON.stringify(result.content)
      : (result.error ?? "Tool call failed.");
    ctx.emitUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: call.id,
      status: worked ? "completed" : "failed",
      content: change ?? [textContent(said)],
      rawOutput: result.ok ? result.content : { error: result.error ?? "Tool call failed." },
      ...place,
    });
    return result;
  }

  async dispose(): Promise<void> {
    await this.local.dispose();
  }

  /** Why the call cannot be made at all in this mode or as it is written. */
  private unusable(call: ToolCall, input: JsonObject): string | undefined {
    const name = String(call.name);
    if (!this.toolNames().includes(name)) return this.notOffered(name);
    const broken = ownString(call, "argumentsError");
    if (broken !== undefined) return `The arguments of ${name} are not a JSON object: ${broken}`;
    return ACTIONS.has(name)
      ? this.options.registry.validateExecution(call.name, input)?.error
      : undefined;
  }

  private notOffered(name: string): string {
    if (this.lacksRules && this.tools.has(name))
      return `This computer has company settings for Omega that this server cannot apply, so '${name}' is unavailable and nothing ran. Use omega chat in a terminal for changes.`;
    if (this.mode === "read-only")
      return `ACP read-only workspace agent does not expose '${name}'. Mutating and execute tools are unavailable.`;
    if (this.mode === "plan" && this.tools.has(name))
      return `plan mode (read-only): proposing changes only, so '${name}' did not run. The person can change the mode in the editor.`;
    return `The agent in the editor has no tool called '${name}'.`;
  }

  private refused(name: string, input: JsonObject, refusal: string): Prepared {
    const card: AcpToolCard = this.tools.has(name)
      ? { title: `${name}: not run`, kind: "other" }
      : this.options.describeRead(name, input);
    return { ...card, refusal };
  }

  /** What the call would do, as a card shows it. Nothing has changed yet. */
  private async prepare(name: string, input: JsonObject): Promise<Prepared> {
    try {
      if (name === "file_write" || name === "edit_file") return await this.prepareEdit(name, input);
      if (name === "file_delete") return await this.prepareDelete(input);
      if (name === "shell") return await this.prepareCommand(input);
    } catch (error) {
      return this.refused(name, input, messageOf(error));
    }
    if (name === PLAN_TOOL_NAME) return { title: "Plan", kind: "think" };
    return this.options.describeRead(name, input);
  }

  private locate(relative: string): readonly AcpToolLocation[] {
    return [{ path: path.resolve(this.options.ctx.session.cwd, relative) }];
  }

  private async prepareEdit(name: string, input: JsonObject): Promise<Prepared> {
    const { guard, root } = this.options;
    const file = await guard(ownString(input, "path") ?? "");
    const before = await lookAt(this.sandbox, root, file);
    const isNew = before === NO_FILE;
    const card = {
      title: `${isNew ? "Create" : "Edit"} ${oneLine(file)}`,
      kind: "edit" as const,
      locations: this.locate(file),
    };
    const holds = async (): Promise<boolean> => {
      const now = await lookAt(this.sandbox, root, await guard(ownString(input, "path") ?? ""));
      return now.print === before.print;
    };
    let content: readonly AcpToolCallContent[];
    if (name === "file_write" && ownString(input, "encoding") === "base64") {
      const bytes = Buffer.byteLength(ownString(input, "content") ?? "", "base64");
      content = [textContent(`${isNew ? "A new" : "Replaces the"} binary file of ${bytes} bytes.`)];
    } else {
      if (!isNew && before.text === undefined)
        return { ...card, refusal: `${file} is not text, or it is too large to show the change.` };
      const after = this.textAfter(name, input, isNew ? undefined : before.text);
      if (typeof after !== "string") return { ...card, refusal: `${after.error} (${file})` };
      if (Buffer.byteLength(after) > MAX_SHOWN_BYTES)
        return {
          ...card,
          refusal: `The change to ${file} is too large to show. Make it in smaller parts.`,
        };
      content = [
        {
          type: "diff",
          path: path.resolve(this.options.ctx.session.cwd, file),
          oldText: isNew ? null : (before.text ?? ""),
          newText: after,
        },
      ];
    }
    return {
      ...card,
      content,
      holds,
      ...(startsSomething(root, file)
        ? {}
        : { grant: { key: "edits", name: "Allow all edits in this session" } }),
    };
  }

  /** The whole file after the call, or why the call would change nothing. */
  private textAfter(
    name: string,
    input: JsonObject,
    before: string | undefined,
  ): string | { readonly error: string } {
    if (name === "file_write") {
      const written = ownString(input, "content") ?? "";
      return ownString(input, "mode") === "append" ? `${before ?? ""}${written}` : written;
    }
    if (before === undefined) return { error: "There is no such file to edit" };
    const outcome = applyFileEdits(before, editsOf(input));
    return outcome.ok ? outcome.updated : { error: outcome.error };
  }

  private async prepareDelete(input: JsonObject): Promise<Prepared> {
    const file = await this.leaf(ownString(input, "path") ?? "");
    const isFolder = lstatSync(path.join(this.options.root, file)).isDirectory();
    const card = {
      title: `Delete ${isFolder ? "the folder " : ""}${oneLine(file)}`,
      kind: "delete" as const,
      locations: this.locate(file),
    };
    if (isFolder && own(input, "recursive") !== true && this.entriesOf(file).length > 0)
      return {
        ...card,
        refusal: `${file} is a folder with files in it. Pass recursive:true to delete it and everything in it.`,
      };
    return {
      ...card,
      content: [
        textContent(
          `Deletes ${isFolder ? "the folder and everything in it" : "the file"}: ${visible(file)}. Omega cannot bring it back.`,
        ),
      ],
    };
  }

  private async prepareCommand(input: JsonObject): Promise<Prepared> {
    const command = ownString(input, "command") ?? "";
    const stdin = ownString(input, "stdin");
    const cwd = await this.options.guard(ownString(input, "cwd") || ".");
    const card = {
      title: oneLine(command),
      kind: "execute" as const,
      ...(cwd === "." ? {} : { locations: this.locate(cwd) }),
    };
    const shell = shellExecutableForSandbox(resolveShellForTarget({}, "local"), "local");
    // Exactly what the shell tool will start.
    const { refusal, unresolved } = await this.local.inspectCommand({
      command: shell,
      args: ["-lc", command],
      cwd,
      ...(stdin !== undefined ? { stdin } : {}),
    });
    if (refusal !== undefined) return { ...card, refusal };
    const risk = classifyHardenedCommandRisk({
      command,
      ...(stdin !== undefined ? { stdin } : {}),
    });
    const isRisky = risk.level === "high" || risk.level === "critical";
    const shown = [
      command,
      ...(cwd === "." ? [] : [`folder: ${cwd}`]),
      ...(stdin === undefined ? [] : [`input:\n${stdin}`]),
      ...(isRisky ? [`${risk.level} risk: ${risk.factors.join(", ").replace(/_/gu, " ")}`] : []),
      ...unresolved.map(({ detail }) => `not checked before it runs: ${detail}`),
    ];
    const text = visible(shown.join("\n"));
    if (Buffer.byteLength(text) > MAX_SHOWN_BYTES)
      return { ...card, refusal: "The command is too long to show. Put it in a file first." };
    return {
      ...card,
      content: [textContent(text)],
      everyTime: unresolved.some(
        ({ factor }) => factor === "confined_file_delete" || factor === "line_not_fully_checked",
      ),
      ...(isRisky || unresolved.length > 0 || text !== shown.join("\n")
        ? {}
        : {
            grant: {
              key: JSON.stringify(["shell", command, cwd, stdin ?? null]),
              name: "Allow this command in this session",
            },
          }),
    };
  }

  /** Whether the call may run: the host's rules first, then the mode, then the person. Undefined when it may. */
  private async settle(
    toolCallId: string,
    name: string,
    input: JsonObject,
    prepared: PreparedCall,
  ): Promise<string | undefined> {
    const ruling = await this.ruling(name, input);
    if (ruling?.decision === "deny")
      return ruling.reason ?? `A rule of this computer denies ${name}.`;
    if (ruling?.decision !== "ask") {
      if (!ACTIONS.has(name)) return undefined;
      if (this.runsUnasked(prepared)) return await this.stale(name, prepared);
    }
    const grant = ruling?.decision === "ask" ? undefined : prepared.grant;
    return (
      (await this.ask(toolCallId, input, prepared, grant)) ?? (await this.stale(name, prepared))
    );
  }

  private async ruling(name: string, input: JsonObject): Promise<AcpToolRuling | undefined> {
    const { toolPolicy, root } = this.options;
    try {
      return await toolPolicy?.({ toolName: name, arguments: input, cwd: root, mode: this.mode });
    } catch (error) {
      return {
        decision: "deny",
        reason: `The rules for ${name} could not be read: ${messageOf(error)}`,
      };
    }
  }

  private runsUnasked({ kind, grant, everyTime }: PreparedCall): boolean {
    if (this.mode === "full-access") return everyTime !== true;
    // An edit without a yes for the session to offer starts something later, and is asked about here as well.
    if (this.mode === "auto-edit" && kind === "edit" && grant !== undefined) return true;
    return grant !== undefined && this.options.grants.has(grant.key);
  }

  /** What changed since the card was made, if that ends the call. */
  private async stale(name: string, prepared: PreparedCall): Promise<string | undefined> {
    if (this.options.ctx.signal.aborted) return "The person stopped this turn, so nothing ran.";
    if (!this.toolNames().includes(name)) return this.notOffered(name);
    if (prepared.holds !== undefined && !(await prepared.holds().catch(() => false)))
      return "The file changed after the person was shown this change, so nothing was written. Read it again first.";
    return undefined;
  }

  /** Asks the person in the editor. Undefined is a yes; everything else is the reason why the call did not run. */
  private async ask(
    toolCallId: string,
    rawInput: JsonObject,
    { title, kind, content, locations }: PreparedCall,
    grant: PreparedCall["grant"],
  ): Promise<string | undefined> {
    const options: AcpPermissionOption[] = [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      ...(grant === undefined
        ? []
        : [{ optionId: "allow_always", name: grant.name, kind: "allow_always" as const }]),
      { optionId: "reject_once", name: "Reject", kind: "reject_once" },
    ];
    const outcome = await this.options.ctx.requestPermission({
      toolCallId,
      title,
      kind: kind === "edit" || kind === "delete" || kind === "execute" ? kind : "other",
      rawInput,
      ...(content !== undefined ? { content } : {}),
      ...(locations !== undefined ? { locations } : {}),
      options,
    });
    // Only an answer that was offered counts: `selected` alone also comes with the no.
    const chosen =
      outcome.outcome === "selected"
        ? options.find(({ optionId }) => optionId === outcome.optionId)?.kind
        : undefined;
    if (chosen === "allow_always" && grant !== undefined) this.options.grants.add(grant.key);
    if (chosen === "allow_once" || chosen === "allow_always") return undefined;
    return chosen === "reject_once"
      ? `Declined: the person said no to this (${title}). It did not run.`
      : `Nobody said yes to this in the editor (${title}), so it did not run.`;
  }

  private async execute(
    name: string,
    input: JsonObject,
    execute: AcpToolExecutor,
  ): Promise<ToolResult> {
    if (!ACTIONS.has(name)) return await execute(input, this.options.readSandbox);
    const result = await execute(input, this.sandbox);
    if (!result.ok) return result;
    // The copies that a result carries for the terminal's own cards are not for the model.
    const content = (this.tools.get(name)?.projectResultForModel?.(result.content) ??
      result.content) as JsonValue;
    return {
      ...result,
      content: name === "shell" ? screenToolResultSecrets(content).value : content,
    };
  }

  private showPlan(input: JsonObject): void {
    const todos = own(input, "todos");
    this.options.ctx.emitUpdate({
      sessionUpdate: "plan",
      entries: (Array.isArray(todos) ? todos : []).map((todo) => {
        const status = ownString(todo, "status");
        return {
          content: ownString(todo, "content") ?? "",
          priority: "medium" as const,
          status: status === "in_progress" || status === "completed" ? status : "pending",
        };
      }),
    });
  }

  /** The path of a thing to delete: a link itself, never what it leads to. */
  private async leaf(input: string): Promise<string> {
    const { root, guard, isProtected } = this.options;
    const named = path.resolve(root, input);
    if (input === "" || named === root) throw new Error("The open folder itself is not deleted.");
    const file = path.join(await guard(path.dirname(named)), path.basename(named));
    if (isProtected(file)) throw new Error(`ACP workspace tool refuses protected path: ${input}`);
    return file;
  }

  private entriesOf(folder: string) {
    return readdirSync(path.join(this.options.root, folder), { withFileTypes: true });
  }

  /** A folder goes only when nothing in it is protected: the yes was for the folder, not for a key in it. */
  private refuseProtectedBelow(folder: string): void {
    const folders = [folder];
    let seen = 0;
    for (let current = folders.pop(); current !== undefined; current = folders.pop()) {
      for (const entry of this.entriesOf(current)) {
        const child = path.join(current, entry.name);
        seen += 1;
        if (seen > MAX_DELETED_ENTRIES) throw new Error(`${folder} holds too many files to check.`);
        if (this.options.isProtected(child))
          throw new Error(`${folder} is not deleted: it holds a protected path, ${child}`);
        if (entry.isDirectory()) folders.push(child);
      }
    }
  }

  /** The reading sandbox, and beside it the ways to change something, each behind the same path guard. */
  private guardedSandbox(): Sandbox {
    const { readSandbox, guard } = this.options;
    const { local } = this;
    return {
      ...readSandbox,
      writeFile: async (file, content) => local.writeFile(await guard(file), content),
      writeFileBytes: async (file, content) => local.writeFileBytes(await guard(file), content),
      deleteFile: async (file) => local.deleteFile(await this.leaf(file)),
      deleteDirectory: async (folder, options) => {
        const place = await this.leaf(folder);
        this.refuseProtectedBelow(place);
        await local.deleteDirectory(place, options);
      },
      run: async (command) => local.run({ ...command, cwd: await guard(command.cwd ?? ".") }),
      inspectCommand: async (command) =>
        local.inspectCommand({ ...command, cwd: await guard(command.cwd ?? ".") }),
      dispose: async () => local.dispose(),
    };
  }
}
