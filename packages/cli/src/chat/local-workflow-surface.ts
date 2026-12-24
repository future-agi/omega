import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { defaultPackageScriptCommand } from "./package-scripts.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const LOCAL_WORKFLOW_PROTOCOL = "omega-chat-local-workflow/v0" as const;

export interface LocalWorkflowSlashCommandsInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly workspaceRoot: string;
  /** `agentRule` runs the line under the rule of the agent's own commands where the shell is not isolated: it asks first. */
  readonly runShell: (command: string, json: boolean, agentRule?: "/test" | "/lint") => Promise<void>;
  readonly listFiles: (path: string, json: boolean) => Promise<void>;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export function createLocalWorkflowSlashCommands<Ctx>(
  input: LocalWorkflowSlashCommandsInput
): readonly ChatSlashCommand<Ctx>[] {
  return [
    {
      name: "/ls",
      summary: "list files through the chat sandbox \u2014 /ls [path]",
      acceptsArgs: true,
      source: "builtin",
      run: async (line) => {
        const parsed = parseBoundaryJson(line, "/ls");
        const listJson = input.json || parsed.json;
        const path = parsed.rest.length > 0 ? parsed.rest : ".";
        emitLocalWorkflowPreflight(input, parsed, listJson, { kind: "list", path });
        await input.listFiles(path, listJson);
      }
    },
    {
      name: "/run",
      summary: "run a governed shell command \u2014 /run <command>",
      acceptsArgs: true,
      source: "builtin",
      run: async (line) => {
        const parsed = parseBoundaryJson(line, "/run");
        const runJson = input.json || parsed.json;
        if (parsed.rest.length === 0) {
          writeOut(input.io, formatLocalWorkflowMissingArgumentError(parsed, runJson, localWorkflowCockpit(input), {
            detail: "missing shell command",
            valid: ["/run <command>", "/run <command> --json"],
            examples: ["/run pnpm test", "/run git status --short --json"]
          }));
          return;
        }
        emitLocalWorkflowPreflight(input, parsed, runJson, { kind: "shell", command: parsed.rest });
        await input.runShell(parsed.rest, runJson);
      }
    },
    {
      name: "/test",
      summary: "run tests; asks first where the sandbox cannot isolate the shell \u2014 /test [command]",
      acceptsArgs: true,
      source: "builtin",
      run: async (line) => {
        const parsed = parseBoundaryJson(line, "/test");
        const testJson = input.json || parsed.json;
        const cmd = parsed.rest.length > 0
          ? parsed.rest
          : defaultPackageScriptCommand(input.workspaceRoot, "test");
        if (cmd === undefined) {
          writeOut(input.io, formatLocalWorkflowMissingArgumentError(parsed, testJson, localWorkflowCockpit(input), {
            detail: "missing test command",
            valid: ["/test <command>", "/test <command> --json"],
            examples: ["/test pnpm test", "/test npm test --json"]
          }));
          return;
        }
        emitLocalWorkflowPreflight(input, parsed, testJson, { kind: "shell", command: cmd });
        await input.runShell(cmd, testJson, "/test");
      }
    },
    {
      name: "/lint",
      summary: "run lint; asks first where the sandbox cannot isolate the shell \u2014 /lint [command]",
      acceptsArgs: true,
      source: "builtin",
      run: async (line) => {
        const parsed = parseBoundaryJson(line, "/lint");
        const lintJson = input.json || parsed.json;
        const cmd = parsed.rest.length > 0
          ? parsed.rest
          : defaultPackageScriptCommand(input.workspaceRoot, "lint");
        if (cmd === undefined) {
          writeOut(input.io, formatLocalWorkflowMissingArgumentError(parsed, lintJson, localWorkflowCockpit(input), {
            detail: "missing lint command",
            valid: ["/lint <command>", "/lint <command> --json"],
            examples: ["/lint pnpm lint", "/lint npm run lint --json"]
          }));
          return;
        }
        emitLocalWorkflowPreflight(input, parsed, lintJson, { kind: "shell", command: cmd });
        await input.runShell(cmd, lintJson, "/lint");
      }
    },
    {
      name: "/git",
      summary: "run a governed git command \u2014 /git <args>",
      acceptsArgs: true,
      source: "builtin",
      run: async (line) => {
        const parsed = parseBoundaryJson(line, "/git");
        const gitJson = input.json || parsed.json;
        if (parsed.rest.length === 0) {
          writeOut(input.io, formatLocalWorkflowMissingArgumentError(parsed, gitJson, localWorkflowCockpit(input), {
            detail: "missing git arguments",
            valid: ["/git <args>", "/git <args> --json"],
            examples: ["/git status --short", "/git diff --stat --json"]
          }));
          return;
        }
        emitLocalWorkflowPreflight(input, parsed, gitJson, { kind: "shell", command: `git ${parsed.rest}` });
        await input.runShell(`git ${parsed.rest}`, gitJson);
      }
    }
  ];
}

interface ParsedBoundaryJson {
  readonly token: string;
  readonly input: string;
  readonly args: string;
  readonly json: boolean;
  readonly rest: string;
}

interface MissingArgumentErrorSpec {
  readonly detail: string;
  readonly valid: readonly string[];
  readonly examples: readonly string[];
}

function parseBoundaryJson(line: string, command: string): ParsedBoundaryJson {
  const input = line.trim();
  const args = input.slice(command.length).trim();
  let rest = args;
  let json = false;
  while (rest === "--json" || rest.startsWith("--json ")) {
    json = true;
    rest = rest.slice("--json".length).trim();
  }
  while (rest === "--json" || rest.endsWith(" --json")) {
    json = true;
    rest = rest.slice(0, -"--json".length).trim();
  }
  return { token: command, input, args, json, rest };
}

function formatLocalWorkflowMissingArgumentError(
  parsed: ParsedBoundaryJson,
  json: boolean,
  workflow: ChatWorkflowCockpitSummary | undefined,
  spec: MissingArgumentErrorSpec
): string {
  const helpToken = parsed.token.slice(1);
  if (json) {
    return `${JSON.stringify({
      commandError: {
        protocol: "omega-chat-command-error/v0",
        input: parsed.input,
        token: parsed.token,
        reason: "missing-arguments",
        ...(parsed.args.length > 0 ? { args: parsed.args } : {}),
        detail: spec.detail,
        valid: spec.valid,
        examples: spec.examples,
        ...(workflow !== undefined ? { workflow } : {}),
        next: {
          help: `/help ${helpToken}`,
          commandsJson: `/commands ${helpToken} --json`
        }
      }
    })}\n`;
  }
  return [
    "",
    `  Command not run: ${parsed.token} ${spec.detail}.`,
    parsed.args.length > 0 ? `  Arguments: ${parsed.args}` : "  Arguments: none",
    `  Valid: ${spec.valid.join(" | ")}`,
    `  Try: ${spec.examples.join(" | ")}`,
    ...(workflow !== undefined ? [`  workflow: ${formatWorkflowCockpitSummary(workflow)}`] : []),
    `  Search: /help ${helpToken}`,
    ""
  ].join("\n");
}

type LocalWorkflowTarget =
  | { readonly kind: "shell"; readonly command: string }
  | { readonly kind: "list"; readonly path: string };

interface LocalWorkflowPreflightReceipt {
  readonly protocol: typeof LOCAL_WORKFLOW_PROTOCOL;
  readonly command: string;
  readonly invokedAs: string;
  readonly target: LocalWorkflowTarget;
  readonly execution: {
    readonly modelTurn: false;
    readonly pendingTurnQueued: false;
    readonly runsShell: boolean;
    readonly listsFiles: boolean;
    readonly governed: true;
  };
  readonly workflow: ChatWorkflowCockpitSummary;
}

function emitLocalWorkflowPreflight(
  input: LocalWorkflowSlashCommandsInput,
  parsed: ParsedBoundaryJson,
  json: boolean,
  target: LocalWorkflowTarget
): void {
  const workflow = localWorkflowCockpit(input);
  if (workflow === undefined) {
    return;
  }
  const receipt = buildLocalWorkflowPreflightReceipt(parsed, target, workflow);
  if (json) {
    writeOut(input.io, `${JSON.stringify({ localWorkflow: receipt })}\n`);
    return;
  }
  writeOut(input.io, formatLocalWorkflowPreflightReceipt(receipt));
}

function buildLocalWorkflowPreflightReceipt(
  parsed: ParsedBoundaryJson,
  target: LocalWorkflowTarget,
  workflow: ChatWorkflowCockpitSummary
): LocalWorkflowPreflightReceipt {
  return {
    protocol: LOCAL_WORKFLOW_PROTOCOL,
    command: parsed.token,
    invokedAs: parsed.input,
    target,
    execution: {
      modelTurn: false,
      pendingTurnQueued: false,
      runsShell: target.kind === "shell",
      listsFiles: target.kind === "list",
      governed: true
    },
    workflow
  };
}

function formatLocalWorkflowPreflightReceipt(receipt: LocalWorkflowPreflightReceipt): string {
  const action = receipt.target.kind === "shell"
    ? `governed shell: ${receipt.target.command}`
    : `sandbox list: ${receipt.target.path}`;
  return [
    "",
    `  local workflow: ${receipt.command} -> ${action}`,
    `  workflow: ${formatWorkflowCockpitSummary(receipt.workflow)}`,
    ""
  ].join("\n");
}

function localWorkflowCockpit(input: LocalWorkflowSlashCommandsInput): ChatWorkflowCockpitSummary | undefined {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? buildWorkflowCockpitSummary(receipt) : undefined;
}
