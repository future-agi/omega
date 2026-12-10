import type { MemoryRecord, MemoryStore } from "@omega/core";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import {
  CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
  CHAT_SETUP_APPLY_COMMAND,
  CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
  CHAT_SETUP_CHECK_COMMAND
} from "./setup-wizard.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const PROJECT_INIT_PROTOCOL = "omega-chat-project-init/v0";
const PROJECT_INIT_COMMAND = "/init --json";
const PROJECT_INIT_MEMORY_TAGS = ["project", "init", "structure"] as const;
const PROJECT_INIT_INSTRUCTION_FILES = [
  "AGENTS.md",
  "CLAUDE.md",
  ".omega/instructions.md"
] as const;
const PROJECT_INIT_NEXT = [
  "/instructions --json",
  "/onboarding --json",
  "/setup questions --json",
  CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
  CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
  CHAT_SETUP_APPLY_COMMAND,
  CHAT_SETUP_CHECK_COMMAND,
  "/readiness --json"
] as const;

export interface ProjectInitSandbox {
  listFiles(path: string): Promise<string[]>;
  readFile(path: string): Promise<string>;
}

export interface ProjectInitSlashCommandInput {
  readonly sandbox: ProjectInitSandbox;
  readonly memory: MemoryStore;
  readonly agentId: string;
  readonly projectId: string;
  readonly io: ChatCommandIo;
  readonly json: boolean;
  /** The session's live directory-trust gate; absent means instruction excerpts are withheld. */
  readonly getTrustAllowsFileInstructions?: () => boolean;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export interface ChatProjectInitReceipt {
  readonly protocol: typeof PROJECT_INIT_PROTOCOL;
  readonly ok: true;
  readonly command: typeof PROJECT_INIT_COMMAND;
  readonly status: "initialized" | "already-exists";
  readonly project: string;
  readonly target: {
    readonly path: ".";
    readonly kind: "workspace-root";
  };
  readonly scan: {
    readonly path: ".";
    readonly entries: number;
    readonly entryLimit: 200;
    readonly truncated: boolean;
    readonly directories: number;
    readonly files: number;
    readonly signals: number;
  };
  readonly writes: {
    readonly memory: {
      readonly scope: "workspace";
      readonly workspaceId: string;
      readonly kind: "project-init";
      readonly tags: typeof PROJECT_INIT_MEMORY_TAGS;
      readonly status: "created" | "skipped-existing" | "failed";
      readonly created: number;
      readonly skipped: number;
      readonly failed: number;
      readonly recordId?: string;
      readonly reason?: string;
    };
  };
  readonly instructions: {
    readonly status: "detected" | "missing" | "withheld";
    readonly files: readonly {
      readonly path: string;
      readonly chars: number;
      readonly preview: string;
    }[];
    readonly appliedBy: "/instructions --json";
    readonly next: readonly string[];
  };
  readonly counts: {
    readonly created: number;
    readonly skipped: number;
    readonly failed: number;
  };
  readonly safety: {
    readonly writes: true;
    readonly writeTargets: readonly ["workspace-memory"];
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly networkCall: false;
    readonly modelTurn: false;
  };
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly next: {
    readonly instructions: "/instructions --json";
    readonly onboarding: "/onboarding --json";
    readonly questions: "/setup questions --json";
    readonly bootstrap: typeof CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND;
    readonly plan: typeof CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND;
    readonly apply: typeof CHAT_SETUP_APPLY_COMMAND;
    readonly check: typeof CHAT_SETUP_CHECK_COMMAND;
    readonly readiness: "/readiness --json";
    readonly sequence: typeof PROJECT_INIT_NEXT;
  };
}

export function createProjectInitSlashCommand<Ctx>(
  input: ProjectInitSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/init",
    summary: "scan the project + seed project memory of its structure",
    source: "builtin",
    match: (line) => slashToken(line) === "/init",
    run: async (line) => {
      const parsed = parseJsonOnlyProjectInitArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatProjectInitArgumentError(line, parsed.args, parsed.json, projectInitWorkflowCockpit(input)));
        return;
      }
      await handleProjectInitCommand({
        ...input,
        json: parsed.json
      });
    }
  };
}

export async function handleProjectInitCommand(input: ProjectInitSlashCommandInput): Promise<void> {
  const workflow = projectInitWorkflowCockpit(input);
  let entries: string[] = [];
  try {
    entries = await input.sandbox.listFiles(".");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    writeOut(
      input.io,
      input.json
        ? `${JSON.stringify({ init: "failed", error: detail, ...(workflow !== undefined ? { workflow } : {}) })}\n`
        : `\n  \u26a0 /init could not scan the project: ${detail}${workflow !== undefined ? `\n  Workflow: ${formatWorkflowCockpitSummary(workflow)}` : ""}\n`
    );
    return;
  }

  const dirs: string[] = [];
  const files: string[] = [];
  for (const entry of entries.slice(0, 200)) {
    try {
      await input.sandbox.listFiles(entry);
      dirs.push(entry);
    } catch {
      files.push(entry);
    }
  }

  const signals: string[] = [];
  const instructionFiles: Array<ChatProjectInitReceipt["instructions"]["files"][number]> = [];
  const readManifest = async (name: string, take: number): Promise<void> => {
    try {
      const raw = await input.sandbox.readFile(name);
      const head = raw.split("\n").slice(0, take).join(" ").replace(/\s+/g, " ").trim();
      if (head.length > 0) {
        signals.push(`${name}: ${head.slice(0, 300)}`);
      }
    } catch {
      // Absent or unreadable; skip.
    }
  };
  const readInstructionSignal = async (name: string): Promise<void> => {
    try {
      const raw = await input.sandbox.readFile(name);
      const normalized = raw.replace(/\s+/g, " ").trim();
      if (normalized.length === 0) {
        return;
      }
      instructionFiles.push({
        path: name,
        chars: raw.length,
        preview: normalized.slice(0, 180)
      });
      signals.push(`${name}: ${normalized.slice(0, 300)}`);
    } catch {
      // Optional instruction file; skip.
    }
  };

  const readmeName = files.find((file) => /^readme(\.md|\.txt)?$/i.test(file));
  if (readmeName !== undefined) {
    await readManifest(readmeName, 6);
  }
  for (const manifest of ["package.json", "pyproject.toml", "Cargo.toml", "go.mod", "pom.xml"]) {
    if (files.includes(manifest)) {
      await readManifest(manifest, 8);
    }
  }
  // Persisted summaries can be recalled into later turns, so instruction excerpts need the same
  // gate as the session's instruction loader. Keep the names-only scan above independent of trust.
  const trustAllowsFileInstructions = input.getTrustAllowsFileInstructions?.() === true;
  if (trustAllowsFileInstructions) {
    for (const instructionFile of PROJECT_INIT_INSTRUCTION_FILES) {
      await readInstructionSignal(instructionFile);
    }
  }

  const summary =
    `Project structure (from /init): directories: ${dirs.slice(0, 40).join(", ") || "(none)"}. ` +
    `top-level files: ${files.slice(0, 40).join(", ") || "(none)"}.` +
    (signals.length > 0 ? ` Signals \u2014 ${signals.join(" | ")}` : "");

  const memoryWrite = await writeProjectInitMemory(input, summary);
  const receipt = buildProjectInitReceipt({
    input,
    entries,
    directories: dirs.length,
    files: files.length,
    signals: signals.length,
    instructionFiles,
    trustAllowsFileInstructions,
    memoryWrite
  });

  if (input.json) {
    writeOut(
      input.io,
      `${JSON.stringify({
        init: "ok",
        directories: dirs.length,
        files: files.length,
        signals: signals.length,
      projectInit: receipt
      })}\n`
    );
    return;
  }

  const memoryOutcome = memoryWrite.status === "created"
    ? "initialized project memory (saved)"
    : memoryWrite.status === "skipped-existing"
      ? "project memory not saved: a summary already exists"
      : "project memory not saved: write failed";
  const instructionOutcome = !trustAllowsFileInstructions
    ? "not read because directory trust withholds instruction files"
    : instructionFiles.length > 0
      ? `${instructionFiles.map((file) => file.path).join(", ")} detected`
      : "no AGENTS.md or CLAUDE.md detected; create AGENTS.md when needed";
  writeOut(
    input.io,
    `\n  \u270e ${memoryOutcome} \u00b7 ${dirs.length} dirs, ${files.length} files` +
      `${signals.length > 0 ? `, ${signals.length} signal(s)` : ""} scanned.\n` +
      "  Project scan complete; inspect stored records with /memory.\n" +
      `  Instructions: ${instructionOutcome}.\n` +
      `${receipt.workflow !== undefined ? `  Workflow: ${formatWorkflowCockpitSummary(receipt.workflow)}\n` : ""}` +
      "  Next: /instructions --json -> /onboarding --json -> /setup next --json\n"
  );
}

async function writeProjectInitMemory(
  input: ProjectInitSlashCommandInput,
  summary: string
): Promise<ChatProjectInitReceipt["writes"]["memory"]> {
  const existing = await findExistingProjectInitMemory(input.memory, input.projectId);
  if (existing !== undefined) {
    return {
      scope: "workspace",
      workspaceId: input.projectId,
      kind: "project-init",
      tags: PROJECT_INIT_MEMORY_TAGS,
      status: "skipped-existing",
      created: 0,
      skipped: 1,
      failed: 0,
      recordId: existing.id,
      reason: "workspace project-init memory already exists"
    };
  }

  try {
    const record = await input.memory.put({
      scope: "workspace",
      agentId: input.agentId,
      workspaceId: input.projectId,
      content: summary,
      tags: [...PROJECT_INIT_MEMORY_TAGS],
      importance: 0.7,
      metadata: { projectId: input.projectId, kind: "project-init" }
    });
    return {
      scope: "workspace",
      workspaceId: input.projectId,
      kind: "project-init",
      tags: PROJECT_INIT_MEMORY_TAGS,
      status: "created",
      created: 1,
      skipped: 0,
      failed: 0,
      recordId: record.id
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      scope: "workspace",
      workspaceId: input.projectId,
      kind: "project-init",
      tags: PROJECT_INIT_MEMORY_TAGS,
      status: "failed",
      created: 0,
      skipped: 0,
      failed: 1,
      reason: detail
    };
  }
}

async function findExistingProjectInitMemory(
  memory: MemoryStore,
  projectId: string
): Promise<MemoryRecord | undefined> {
  try {
    const records = await memory.list("workspace", { identity: { workspaceId: projectId } }); // as this project, not every tenant
    return records.find((record) =>
      record.workspaceId === projectId &&
      record.metadata?.projectId === projectId &&
      record.metadata?.kind === "project-init" &&
      (record.tags ?? []).includes("init")
    );
  } catch {
    return undefined;
  }
}

function buildProjectInitReceipt(input: {
  readonly input: ProjectInitSlashCommandInput;
  readonly entries: readonly string[];
  readonly directories: number;
  readonly files: number;
  readonly signals: number;
  readonly instructionFiles: ChatProjectInitReceipt["instructions"]["files"];
  readonly trustAllowsFileInstructions: boolean;
  readonly memoryWrite: ChatProjectInitReceipt["writes"]["memory"];
}): ChatProjectInitReceipt {
  const workflow = projectInitWorkflowCockpit(input.input);
  return {
    protocol: PROJECT_INIT_PROTOCOL,
    ok: true,
    command: PROJECT_INIT_COMMAND,
    status: input.memoryWrite.status === "skipped-existing" ? "already-exists" : "initialized",
    project: input.input.projectId,
    target: {
      path: ".",
      kind: "workspace-root"
    },
    scan: {
      path: ".",
      entries: input.entries.length,
      entryLimit: 200,
      truncated: input.entries.length > 200,
      directories: input.directories,
      files: input.files,
      signals: input.signals
    },
    writes: {
      memory: input.memoryWrite
    },
    instructions: {
      status: !input.trustAllowsFileInstructions ? "withheld" : input.instructionFiles.length > 0 ? "detected" : "missing",
      files: input.instructionFiles,
      appliedBy: "/instructions --json",
      next: !input.trustAllowsFileInstructions || input.instructionFiles.length > 0
        ? ["/instructions --json", "/onboarding --json", "/setup next --json"]
        : ["/instructions --json", "create AGENTS.md", "/onboarding --json", "/setup next --json"]
    },
    counts: {
      created: input.memoryWrite.created,
      skipped: input.memoryWrite.skipped,
      failed: input.memoryWrite.failed
    },
    safety: {
      writes: true,
      writeTargets: ["workspace-memory"],
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      networkCall: false,
      modelTurn: false
    },
    ...(workflow !== undefined ? { workflow } : {}),
    next: {
      instructions: "/instructions --json",
      onboarding: "/onboarding --json",
      questions: "/setup questions --json",
      bootstrap: CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
      plan: CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
      apply: CHAT_SETUP_APPLY_COMMAND,
      check: CHAT_SETUP_CHECK_COMMAND,
      readiness: "/readiness --json",
      sequence: PROJECT_INIT_NEXT
    }
  };
}

function parseJsonOnlyProjectInitArgs(
  line: string,
  globalJson: boolean
): { readonly ok: true; readonly json: boolean } | { readonly ok: false; readonly json: boolean; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json");
  if (extras.length === 0) {
    return { ok: true, json };
  }
  return {
    ok: false,
    json,
    args: args.join(" ")
  };
}

function formatProjectInitArgumentError(
  line: string,
  args: string,
  json: boolean,
  workflow?: ChatWorkflowCockpitSummary
): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token: "/init",
    reason: "unexpected-arguments",
    args,
    valid: ["--json"],
    examples: ["/init --json"],
    ...(workflow !== undefined ? { workflow } : {})
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    "  Command not run: /init only accepts --json.",
    `  Extra arguments: ${args}`,
    ...(workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(workflow)}`] : []),
    "  Try: /init --json",
    "  Search: /help init",
    ""
  ].join("\n");
}

function projectInitWorkflowCockpit(
  input: Pick<ProjectInitSlashCommandInput, "getLastWorkflowReceipt">
): ChatWorkflowCockpitSummary | undefined {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? buildWorkflowCockpitSummary(receipt) : undefined;
}
