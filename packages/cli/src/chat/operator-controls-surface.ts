import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { formatChatEmptyStateReceipt } from "./empty-state-next-steps.js";
import {
  chatRichEnabled,
  effectiveChatEffort,
  formatControlReceipt,
  handleSideNoteCommand,
  isEffortMode,
  operatorSnapshot,
  parseBooleanToggle,
  pushUniqueBounded,
  type ChatOperatorState
} from "./operator-state.js";
import { CHAT_EFFORT_ARGUMENT_SPEC, normalizeChatEffortMode } from "./operator-effort.js";
import { applyExplicitEffortPosture, applyFastModePosture, readEffortPosture, writeEffortPosture } from "./operator-effort-posture.js";
import type { ChatCommandIo } from "./types.js";
import { truncateText, writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

export const OPERATOR_CONTROL_PROTOCOL = "omega-chat-operator-control/v0";

export interface OperatorControlSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly rich: boolean;
  readonly state: ChatOperatorState;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

interface ParsedOperatorArgs {
  readonly token: string;
  readonly args: readonly string[];
  readonly values: readonly string[];
  readonly value: string;
  readonly json: boolean;
}

interface OperatorArgumentSpec {
  readonly valid: readonly string[];
  readonly examples: readonly string[];
  readonly allowEmpty: boolean;
}

export function createOperatorControlSlashCommands<Ctx>(
  input: OperatorControlSlashCommandInput
): readonly ChatSlashCommand<Ctx>[] {
  return [
    {
      name: "/raw",
      summary: "toggle raw token output \u2014 /raw [on|off]",
      acceptsArgs: true,
      source: "builtin",
      run: (line) => runRawCommand(input, line)
    },
    {
      name: "/verbose",
      aliases: ["/details"],
      summary: "toggle expanded tool/detail rendering \u2014 /verbose [on|off]",
      acceptsArgs: true,
      source: "builtin",
      run: (line) => runVerboseCommand(input, line)
    },
    {
      name: "/fast",
      summary: "toggle or show fast-response steering - /fast [on|off|status]",
      acceptsArgs: true,
      source: "builtin",
      run: (line) => runFastCommand(input, line)
    },
    {
      name: "/effort",
      summary: "set native reasoning effort - /effort low|medium|high|xhigh",
      acceptsArgs: true,
      source: "builtin",
      run: (line) => runEffortCommand(input, line)
    },
    {
      name: "/personality",
      summary: "set response personality \u2014 /personality <style|default>",
      acceptsArgs: true,
      source: "builtin",
      run: (line) => runResponseStyleCommand(input, line, "personality")
    },
    {
      name: "/output-style",
      aliases: ["/style"],
      summary: "set response output style \u2014 /output-style <style|default>",
      acceptsArgs: true,
      source: "builtin",
      run: (line) => runResponseStyleCommand(input, line, "output-style")
    },
    {
      name: "/goal",
      summary: "set or show active session goal \u2014 /goal <goal|clear>",
      acceptsArgs: true,
      source: "builtin",
      run: (line) => runGoalCommand(input, line)
    },
    {
      name: "/side",
      aliases: ["/btw"],
      summary: "add side-channel instruction carried into future turns \u2014 /side <note>",
      acceptsArgs: true,
      source: "builtin",
      run: (line) => {
        const parsed = parseFreeFormOperatorArgs(input, line);
        writeOut(input.io, formatSideNoteCommand(input, parsed.value, parsed.json));
      }
    }
  ];
}

function runVerboseCommand(input: OperatorControlSlashCommandInput, line: string): void {
  const parsedArgs = parseOperatorArgs(input, line);
  if (!singleValueOperatorArgsOk(input, line, parsedArgs, {
    valid: ["on", "off", "--json"],
    examples: ["/verbose on", "/verbose off", "/details --json"],
    allowEmpty: true
  })) {
    return;
  }
  const parsed = parseBooleanToggle(parsedArgs.value, input.state.verboseMode);
  if (parsed === undefined) {
    writeOut(input.io, formatOperatorArgumentError(line, parsedArgs, "expected on|off", {
      valid: ["on", "off", "--json"],
      examples: ["/verbose on", "/verbose off", "/details --json"],
      allowEmpty: true
    }));
    return;
  }
  input.state.verboseMode = parsed;
  writeOut(input.io, formatOperatorControlReceipt(input, "verbose", { ...operatorSnapshot(input.state) }, parsedArgs.json));
}

function runRawCommand(input: OperatorControlSlashCommandInput, line: string): void {
  const parsedArgs = parseOperatorArgs(input, line);
  if (!singleValueOperatorArgsOk(input, line, parsedArgs, {
    valid: ["on", "off", "--json"],
    examples: ["/raw on", "/raw off", "/raw --json"],
    allowEmpty: true
  })) {
    return;
  }
  const parsed = parseBooleanToggle(parsedArgs.value, input.state.rawMode);
  if (parsed === undefined) {
    writeOut(input.io, formatOperatorArgumentError(line, parsedArgs, "expected on|off", {
      valid: ["on", "off", "--json"],
      examples: ["/raw on", "/raw off", "/raw --json"],
      allowEmpty: true
    }));
    return;
  }
  input.state.rawMode = parsed;
  writeOut(
    input.io,
    formatOperatorControlReceipt(input, "raw", {
      rawMode: input.state.rawMode,
      richRendering: chatRichEnabled(input.rich, input.state)
    }, parsedArgs.json)
  );
}

function runFastCommand(input: OperatorControlSlashCommandInput, line: string): void {
  const parsedArgs = parseOperatorArgs(input, line);
  if (!singleValueOperatorArgsOk(input, line, parsedArgs, {
    valid: ["on", "off", "status", "--json"],
    examples: ["/fast status", "/fast on", "/fast off", "/fast --json"],
    allowEmpty: true
  })) {
    return;
  }
  if (parsedArgs.value.length === 0 || /^status$/i.test(parsedArgs.value)) {
    writeOut(input.io, formatOperatorControlReceipt(input, "fast", {
      ...operatorSnapshot(input.state),
      command: "/fast status",
      status: input.state.fastMode ? "on" : "off",
      effectiveEffort: effectiveChatEffort(input.state)
    }, parsedArgs.json));
    return;
  }
  const parsed = parseBooleanToggle(parsedArgs.value, input.state.fastMode);
  if (parsed === undefined) {
    writeOut(input.io, formatOperatorArgumentError(line, parsedArgs, "expected on|off|status", {
      valid: ["on", "off", "status", "--json"],
      examples: ["/fast status", "/fast on", "/fast off", "/fast --json"],
      allowEmpty: true
    }));
    return;
  }
  // GATE-RW-204: fast mode is TEMPORARY — hand the displaced posture back on the way out.
  writeEffortPosture(input.state, applyFastModePosture(readEffortPosture(input.state), parsed));
  writeOut(input.io, formatOperatorControlReceipt(input, "fast", { ...operatorSnapshot(input.state) }, parsedArgs.json));
}

function runEffortCommand(input: OperatorControlSlashCommandInput, line: string): void {
  const parsedArgs = parseOperatorArgs(input, line);
  if (!singleValueOperatorArgsOk(input, line, parsedArgs, {
    valid: CHAT_EFFORT_ARGUMENT_SPEC.valid,
    examples: CHAT_EFFORT_ARGUMENT_SPEC.examples,
    allowEmpty: true
  })) {
    return;
  }
  if (parsedArgs.value.length === 0) {
    writeOut(input.io, formatOperatorControlReceipt(input, "effort", {
      effort: input.state.effort,
      fastMode: input.state.fastMode,
      effectiveEffort: effectiveChatEffort(input.state)
    }, parsedArgs.json));
    return;
  }
  if (!isEffortMode(parsedArgs.value)) {
    writeOut(input.io, formatOperatorArgumentError(line, parsedArgs, CHAT_EFFORT_ARGUMENT_SPEC.expected, {
      valid: CHAT_EFFORT_ARGUMENT_SPEC.valid,
      examples: CHAT_EFFORT_ARGUMENT_SPEC.examples,
      allowEmpty: true
    }));
    return;
  }
  writeEffortPosture(input.state, applyExplicitEffortPosture(normalizeChatEffortMode(parsedArgs.value)!));
  writeOut(input.io, formatOperatorControlReceipt(input, "effort", {
    effort: input.state.effort,
    fastMode: input.state.fastMode,
    effectiveEffort: effectiveChatEffort(input.state)
  }, parsedArgs.json));
}

function runResponseStyleCommand(
  input: OperatorControlSlashCommandInput,
  line: string,
  command: "personality" | "output-style"
): void {
  const parsed = parseResponseStyleArgs(input, line);
  // Two settings, one grammar: `/personality` is the voice, `/output-style` the answer's shape. They
  // used to share `state.personality`, so a style silently replaced the personality.
  const field = command === "output-style" ? "outputStyle" : "personality";
  if (parsed.value.length > 0) {
    input.state[field] = /^(default|reset|clear)$/i.test(parsed.value) ? "default" : truncateText(parsed.value, 120);
  }
  writeOut(input.io, formatOperatorControlReceipt(input, command, { [field]: input.state[field] }, parsed.json));
}

function runGoalCommand(input: OperatorControlSlashCommandInput, line: string): void {
  const parsed = parseFreeFormOperatorArgs(input, line);
  // `/goal status` and `/goal show` READ the goal. They used to set it to the literal word, which
  // every later prompt then carried as "Active goal: status".
  if (parsed.value.length === 0 || /^(status|show)$/i.test(parsed.value)) {
    writeOut(input.io, formatOperatorControlReceipt(input, "goal", { goal: input.state.goal ?? "none" }, parsed.json));
    return;
  }
  input.state.goal = /^(clear|reset|none)$/i.test(parsed.value) ? undefined : truncateText(parsed.value, 240);
  writeOut(input.io, formatOperatorControlReceipt(input, "goal", { goal: input.state.goal ?? "none" }, parsed.json));
}

function formatOperatorControlReceipt(
  input: OperatorControlSlashCommandInput,
  command: string,
  payload: Record<string, unknown>,
  json: boolean
): string {
  const workflow = operatorWorkflowCockpit(input).workflow;
  if (workflow === undefined) {
    return formatControlReceipt(command, json ? protocolOperatorControlPayload(payload) : payload, json);
  }
  if (json) {
    return `${JSON.stringify({ [command]: { ...protocolOperatorControlPayload(payload), workflow } })}\n`;
  }
  return `${formatControlReceipt(command, payload, false).trimEnd()}\n  workflow: ${formatWorkflowCockpitSummary(workflow)}\n`;
}

function formatSideNoteCommand(
  input: OperatorControlSlashCommandInput,
  note: string,
  json: boolean
): string {
  const workflow = operatorWorkflowCockpit(input).workflow;
  if (workflow === undefined) {
    return formatSideNoteCommandWithoutWorkflow(note, input.state, json);
  }
  if (note.length === 0) {
    if (json) {
      return `${JSON.stringify({ side: { protocol: OPERATOR_CONTROL_PROTOCOL, notes: input.state.sideNotes, workflow } })}\n`;
    }
    const workflowLine = `  workflow: ${formatWorkflowCockpitSummary(workflow)}\n`;
    if (input.state.sideNotes.length === 0) {
      // GATE-RW-205 — same empty-state next step the workflow-less path prints, above the cockpit line.
      return `\n${formatChatEmptyStateReceipt("side", "  ")}\n${workflowLine}`;
    }
    return `\n  side notes:\n${workflowLine}${input.state.sideNotes.map((item, index) => `    ${index + 1}. ${item}`).join("\n")}\n`;
  }
  if (/^(clear|reset|none)$/i.test(note)) {
    const cleared = input.state.sideNotes.length;
    input.state.sideNotes.length = 0;
    return json
      ? `${JSON.stringify({ side: { protocol: OPERATOR_CONTROL_PROTOCOL, cleared, workflow } })}\n`
      : `\n  cleared ${cleared} side note(s).\n  workflow: ${formatWorkflowCockpitSummary(workflow)}\n`;
  }
  pushUniqueBounded(input.state.sideNotes, truncateText(note, 240), 12);
  return json
    ? `${JSON.stringify({ side: { protocol: OPERATOR_CONTROL_PROTOCOL, ok: true, notes: input.state.sideNotes, workflow } })}\n`
    : `\n  side note added (${input.state.sideNotes.length} active).\n  workflow: ${formatWorkflowCockpitSummary(workflow)}\n`;
}

function protocolOperatorControlPayload(payload: Record<string, unknown>): Record<string, unknown> {
  return { protocol: OPERATOR_CONTROL_PROTOCOL, ...payload };
}

function formatSideNoteCommandWithoutWorkflow(
  note: string,
  state: ChatOperatorState,
  json: boolean
): string {
  if (!json) {
    return handleSideNoteCommand(note, state, false);
  }
  if (note.length === 0) {
    return `${JSON.stringify({ side: { protocol: OPERATOR_CONTROL_PROTOCOL, notes: state.sideNotes } })}\n`;
  }
  if (/^(clear|reset|none)$/i.test(note)) {
    const cleared = state.sideNotes.length;
    state.sideNotes.length = 0;
    return `${JSON.stringify({ side: { protocol: OPERATOR_CONTROL_PROTOCOL, cleared } })}\n`;
  }
  pushUniqueBounded(state.sideNotes, truncateText(note, 240), 12);
  return `${JSON.stringify({ side: { protocol: OPERATOR_CONTROL_PROTOCOL, ok: true, notes: state.sideNotes } })}\n`;
}

function operatorWorkflowCockpit(input: Pick<OperatorControlSlashCommandInput, "getLastWorkflowReceipt">): {
  readonly workflow?: ChatWorkflowCockpitSummary;
} {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? { workflow: buildWorkflowCockpitSummary(receipt) } : {};
}

function parseOperatorArgs(input: OperatorControlSlashCommandInput, line: string): ParsedOperatorArgs {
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

function parseResponseStyleArgs(input: OperatorControlSlashCommandInput, line: string): ParsedOperatorArgs {
  return parseFreeFormOperatorArgs(input, line);
}

function parseFreeFormOperatorArgs(input: OperatorControlSlashCommandInput, line: string): ParsedOperatorArgs {
  const token = slashToken(line);
  const args = token.length > 0 ? line.trim().slice(token.length).trim().split(/\s+/).filter(Boolean) : [];
  const control = parseJsonControlArgs(args);
  return {
    token,
    args,
    values: control.bodyArgs,
    json: input.json || control.json,
    value: control.bodyArgs.join(" ")
  };
}

function parseJsonControlArgs(args: readonly string[]): { readonly json: boolean; readonly bodyArgs: readonly string[] } {
  let start = 0;
  let end = args.length;
  let json = false;
  while (start < end && args[start] === "--json") {
    json = true;
    start += 1;
  }
  while (end > start && args[end - 1] === "--json") {
    json = true;
    end -= 1;
  }
  return { json, bodyArgs: args.slice(start, end) };
}

function singleValueOperatorArgsOk(
  input: OperatorControlSlashCommandInput,
  line: string,
  parsed: ParsedOperatorArgs,
  spec: OperatorArgumentSpec
): boolean {
  if (parsed.values.length === 0 && spec.allowEmpty) {
    return true;
  }
  if (parsed.values.length <= 1) {
    return true;
  }
  writeOut(input.io, formatOperatorArgumentError(line, parsed, "expected one value", spec));
  return false;
}

function formatOperatorArgumentError(
  line: string,
  parsed: ParsedOperatorArgs,
  detail: string,
  spec: OperatorArgumentSpec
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
        next: {
          help: `/help ${helpToken}`,
          commandsJson: `/commands ${helpToken} --json`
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
    `  Search: /help ${helpToken}`,
    ""
  ].join("\n");
}
