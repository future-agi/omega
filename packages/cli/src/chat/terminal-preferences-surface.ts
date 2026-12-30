import { nameInWords } from "./chats-in-words.js";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import {
  chatRichEnabled,
  formatControlReceipt,
  isThemeMode,
  parseBooleanToggle, formatFullScreenOnlyRefusal,
  type ChatOperatorState
} from "./operator-state.js";
import { CHAT_TERMINAL_COMMAND_REFERENCE } from "./terminal-command-reference.js";
import type { ChatCommandIo } from "./types.js";
import { truncateText, writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import { isTypedAtTerminal } from "./terminal-io.js";
import { BUILT_IN_THEME_NAMES } from "./tui/theme-catalog.js";

export const TERMINAL_PREFERENCE_PROTOCOL = "omega-chat-terminal-preference/v0";

export interface TerminalPreferenceSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly rich: boolean;
  /** Whether a person reads the answer; a script and `/verbose` get every row. */
  readonly person?: () => boolean;
  readonly state: ChatOperatorState;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  /** The chat that fills the terminal: its rows below the message box are not the line that the line chat prints after each answer. */
  readonly hasRows?: boolean;
  /**
   * Persist the `/title` value onto the session's durable record (QA #9) — wire this to
   * `persistSessionTitle(sessionStore, sessionRecordId, title)` so titles survive a restart and show
   * in `/sessions` + the TUI session picker. `undefined` clears the persisted title.
   */
  readonly persistTitle?: (title: string | undefined) => void | Promise<void>;
}

interface ParsedTerminalPreferenceArgs {
  readonly token: string;
  readonly args: readonly string[];
  readonly values: readonly string[];
  readonly value: string;
  readonly json: boolean;
}

interface TerminalPreferenceArgumentSpec {
  readonly valid: readonly string[];
  readonly examples: readonly string[];
  readonly allowEmpty: boolean;
}

export function createTerminalPreferenceSlashCommands<Ctx>(
  input: TerminalPreferenceSlashCommandInput
): readonly ChatSlashCommand<Ctx>[] {
  return [
    {
      name: "/title",
      aliases: ["/rename"],
      summary: "set or show the session title \u2014 /title <title|clear>",
      acceptsArgs: true,
      source: "builtin",
      run: (line) => runTitleCommand(input, line)
    },
    {
      name: "/theme",
      summary: "set terminal theme mode \u2014 /theme auto|plain|color",
      acceptsArgs: true,
      source: "builtin",
      run: (line) => runThemeCommand(input, line)
    },
    {
      name: "/statusline",
      summary: "toggle compact statusline metadata \u2014 /statusline [on|off]",
      acceptsArgs: true,
      source: "builtin",
      run: (line) => runStatuslineCommand(input, line)
    },
    {
      name: "/keymap",
      summary: LINE_MODE_KEYMAP_SUMMARY,
      acceptsArgs: true,
      source: "builtin",
      run: (line) => runKeymapCommand(input, line)
    },
    {
      name: "/vim",
      summary: LINE_MODE_VIM_SUMMARY,
      acceptsArgs: true,
      source: "builtin",
      run: (line) => runVimCommand(input, line)
    }
  ];
}

async function runTitleCommand(input: TerminalPreferenceSlashCommandInput, line: string): Promise<void> {
  const parsed = parseFreeFormTerminalPreferenceArgs(input, line);
  if (parsed.value.length === 0) {
    writeOut(input.io, titleReceipt(input, parsed.json, false));
    return;
  }
  input.state.title = /^(clear|reset|none)$/i.test(parsed.value) ? undefined : truncateText(parsed.value.length > 120 ? withoutShownSecrets(parsed.value) : parsed.value, 120);
  writeOut(input.io, titleReceipt(input, parsed.json, true));
  // QA #9: titles used to live only in memory and were lost on resume; persist onto the durable
  // session record (best-effort — the receipt above reflects the live state either way).
  await input.persistTitle?.(input.state.title);
}

const titleReceipt = (input: TerminalPreferenceSlashCommandInput, json: boolean, isNew: boolean): string =>
  !json && input.person?.() === true
    ? nameInWords(input.state.title, isNew)
    : formatTerminalPreferenceReceipt(input, "title", { title: input.state.title ?? "untitled" }, json);

function runThemeCommand(input: TerminalPreferenceSlashCommandInput, line: string): void {
  const parsed = parseTerminalPreferenceArgs(input, line);
  if (!singleValueTerminalPreferenceArgsOk(input, line, parsed, {
    valid: ["auto", "plain", "color", "--json"],
    examples: ["/theme auto", "/theme plain", "/theme color --json"],
    allowEmpty: true
  })) {
    return;
  }
  if (parsed.value.length === 0) {
    writeOut(input.io, formatTerminalPreferenceReceipt(input, "theme", {
      theme: input.state.theme,
      richRendering: chatRichEnabled(input.rich, input.state)
    }, parsed.json));
    return;
  }
  if (!isThemeMode(parsed.value)) {
    writeOut(input.io, formatTerminalPreferenceArgumentError(line, parsed, "expected auto|plain|color", {
      valid: ["auto", "plain", "color", "--json"],
      examples: ["/theme auto", "/theme plain", "/theme color --json"],
      allowEmpty: true
    }));
    tellAboutPalette(input.io, parsed.value.toLowerCase());
    return;
  }
  input.state.theme = parsed.value;
  writeOut(input.io, formatTerminalPreferenceReceipt(input, "theme", {
    theme: input.state.theme,
    richRendering: chatRichEnabled(input.rich, input.state)
  }, parsed.json));
}

/** A palette name is not a mode of this chat. A script gets the line on stderr: its stdout holds what it held in 1.9.0. */
function tellAboutPalette(io: ChatCommandIo, name: string): void {
  if (!(BUILT_IN_THEME_NAMES as readonly string[]).includes(name)) return;
  const line = `${name} is a palette of the full-screen chat. Choose it with: omega theme set ${name}`;
  if (isTypedAtTerminal(io)) writeOut(io, `  ${line}\n`);
  else (io.stderr ?? process.stderr).write(`${line}\n`);
}

const ROWS_ARE_SHORT =
  "The last row says less now: the folder, the branch and the model. /statusline brings the rest back. What Omega may do, what runs and how much context is left always stay.";
const ROWS_ARE_WHOLE = "The last row says everything again, also the effort and the cost.";

function runStatuslineCommand(input: TerminalPreferenceSlashCommandInput, line: string): void {
  const parsedArgs = parseTerminalPreferenceArgs(input, line);
  if (!singleValueTerminalPreferenceArgsOk(input, line, parsedArgs, {
    valid: ["on", "off", "--json"],
    examples: ["/statusline on", "/statusline off", "/statusline --json"],
    allowEmpty: true
  })) {
    return;
  }
  // An explicit `--json` with no value is a read: it never flips the status line.
  if (parsedArgs.values.length === 0 && parsedArgs.args.includes("--json")) {
    writeOut(input.io, formatTerminalPreferenceReceipt(input, "statusline", { statusline: input.state.statusline }, parsedArgs.json));
    return;
  }
  const parsed = parseBooleanToggle(parsedArgs.value, input.state.statusline);
  if (parsed === undefined) {
    writeOut(input.io, formatTerminalPreferenceArgumentError(line, parsedArgs, "expected on|off", {
      valid: ["on", "off", "--json"],
      examples: ["/statusline on", "/statusline off", "/statusline --json"],
      allowEmpty: true
    }));
    return;
  }
  input.state.statusline = parsed;
  if (input.hasRows === true && !parsedArgs.json) {
    writeOut(input.io, `${parsed ? ROWS_ARE_WHOLE : ROWS_ARE_SHORT}\n`);
    return;
  }
  writeOut(input.io, formatTerminalPreferenceReceipt(input, "statusline", { statusline: input.state.statusline }, parsedArgs.json));
}

/**
 * OT-FIX-TUI-2 — line mode has no vim editing (its input is a plain line reader), so `/keymap` and `/vim`
 * here only SHOW the preference: the chat config's `terminalPreferences.keymap` / `.vimMode`, which the
 * full-screen terminal's composer starts from when no `/vim` choice is saved there. A value (`vim`,
 * `on`, ...) is refused with {@link formatFullScreenOnlyRefusal}: the setters used to record a flag that
 * only `/status` and the status line ever read.
 */
function runKeymapCommand(input: TerminalPreferenceSlashCommandInput, line: string): void {
  const parsed = parseTerminalPreferenceArgs(input, line);
  if (parsed.values.length > 0) {
    writeOut(input.io, formatFullScreenOnlyRefusal(line, parsed, "keymap"));
    return;
  }
  writeOut(input.io, formatTerminalPreferenceReceipt(input, "keymap", {
    keymap: input.state.keymap,
    vimMode: input.state.vimMode,
    appliesTo: "full-screen-terminal"
  }, parsed.json));
}

function runVimCommand(input: TerminalPreferenceSlashCommandInput, line: string): void {
  const parsed = parseTerminalPreferenceArgs(input, line);
  if (parsed.values.length > 0) {
    writeOut(input.io, formatFullScreenOnlyRefusal(line, parsed, "vim"));
    return;
  }
  writeOut(input.io, formatTerminalPreferenceReceipt(input, "vim", {
    vimMode: input.state.vimMode,
    keymap: input.state.keymap,
    appliesTo: "full-screen-terminal"
  }, parsed.json));
}

/** The line-mode `/keymap` row: it shows the preference; vim keys are the full-screen terminal's. */
export const LINE_MODE_KEYMAP_SUMMARY =
  "show the keymap preference \u2014 line mode has no vim editing; /keymap vim|default works in the full-screen terminal";
/** The line-mode `/vim` row: it shows the preference; vim keys are the full-screen terminal's. */
export const LINE_MODE_VIM_SUMMARY =
  "show the vim-keys preference \u2014 line mode has no vim editing; /vim on|off works in the full-screen terminal";

function formatTerminalPreferenceReceipt(
  input: TerminalPreferenceSlashCommandInput,
  command: string,
  payload: Record<string, unknown>,
  json: boolean
): string {
  const workflow = terminalPreferenceWorkflowCockpit(input).workflow;
  if (workflow === undefined) {
    return formatControlReceipt(command, json ? protocolTerminalPreferencePayload(payload) : payload, json);
  }
  if (json) {
    return `${JSON.stringify({ [command]: { ...protocolTerminalPreferencePayload(payload), workflow } })}\n`;
  }
  return `${formatControlReceipt(command, payload, false).trimEnd()}\n  workflow: ${formatWorkflowCockpitSummary(workflow)}\n`;
}

function protocolTerminalPreferencePayload(payload: Record<string, unknown>): Record<string, unknown> {
  return { protocol: TERMINAL_PREFERENCE_PROTOCOL, ...payload };
}

function terminalPreferenceWorkflowCockpit(input: Pick<TerminalPreferenceSlashCommandInput, "getLastWorkflowReceipt">): {
  readonly workflow?: ChatWorkflowCockpitSummary;
} {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? { workflow: buildWorkflowCockpitSummary(receipt) } : {};
}

function parseFreeFormTerminalPreferenceArgs(
  input: TerminalPreferenceSlashCommandInput,
  line: string
): ParsedTerminalPreferenceArgs {
  const token = slashToken(line);
  const args = token.length > 0 ? line.trim().slice(token.length).trim().split(/\s+/).filter(Boolean) : [];
  let start = 0;
  let end = args.length;
  let json = input.json;
  while (start < end && args[start] === "--json") {
    json = true;
    start += 1;
  }
  while (end > start && args[end - 1] === "--json") {
    json = true;
    end -= 1;
  }
  const values = args.slice(start, end);
  return {
    token,
    args,
    values,
    json,
    value: values.join(" ")
  };
}

function parseTerminalPreferenceArgs(
  input: TerminalPreferenceSlashCommandInput,
  line: string
): ParsedTerminalPreferenceArgs {
  const token = slashToken(line);
  const args = token.length > 0 ? line.trim().slice(token.length).trim().split(/\s+/).filter(Boolean) : [];
  const values = args.filter((arg) => arg !== "--json");
  const json = input.json || args.includes("--json");
  return {
    token,
    args,
    values,
    json,
    value: values.join(" ")
  };
}

function singleValueTerminalPreferenceArgsOk(
  input: TerminalPreferenceSlashCommandInput,
  line: string,
  parsed: ParsedTerminalPreferenceArgs,
  spec: TerminalPreferenceArgumentSpec
): boolean {
  if (parsed.values.length === 0 && spec.allowEmpty) {
    return true;
  }
  if (parsed.values.length <= 1) {
    return true;
  }
  writeOut(input.io, formatTerminalPreferenceArgumentError(line, parsed, "expected one value", spec));
  return false;
}

function formatTerminalPreferenceArgumentError(
  line: string,
  parsed: ParsedTerminalPreferenceArgs,
  detail: string,
  spec: TerminalPreferenceArgumentSpec
): string {
  const token = parsed.token || slashToken(line);
  const input = line.trim();
  const args = parsed.args.join(" ");
  const helpToken = token.slice(1);
  if (parsed.json) {
    return `${JSON.stringify({
      commandError: {
        protocol: "omega-chat-command-error/v0",
        input,
        token,
        reason: "invalid-arguments",
        ...(args.length > 0 ? { args } : {}),
        detail,
        valid: spec.valid,
        examples: spec.examples,
        commandReference: CHAT_TERMINAL_COMMAND_REFERENCE,
        safeNextCommands: CHAT_TERMINAL_COMMAND_REFERENCE.safeNextCommands,
        next: {
          help: `/help ${helpToken}`,
          commandsJson: `/commands ${helpToken} --json`,
          safeCommands: CHAT_TERMINAL_COMMAND_REFERENCE.safeNextCommands
        }
      }
    })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} ${detail}.`,
    args.length > 0 ? `  Arguments: ${args}` : "  Arguments: none",
    `  Valid: ${spec.valid.join(" | ")}`,
    `  Try: ${spec.examples.join(" | ")}`,
    `  Safe next: ${CHAT_TERMINAL_COMMAND_REFERENCE.safeNextCommands.join(" | ")}`,
    `  Search: /help ${helpToken}`,
    ""
  ].join("\n");
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, keep their place.
import { withoutShownSecrets } from "./shown-secrets.js";
