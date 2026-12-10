/**
 * Lead ruling 183 (FORGE-STUB polish 4, open question 12): Omega's own CLI tools that carried only `local` provenance
 * carry the built-in identity of their name too, so `local` is left to the embedder's own code. Every one of them that
 * declares itself read-only is stamped (enumerated from the code: every CLI tool constructor with
 * `provenance: { kind: "local" }` and no identity at bc7d7e5b9): the status tools, the task-tree status, receipts and
 * planner tools, `recall`, `session_search`, `file_search` and the two candidate-resolution submission tools. (The tau2
 * simulation fixture's tools, `tui-sim-fixture-tools.ts`, take their names and `readOnly` from the fixture file, so no
 * identity is stamped on them; `omega init` and the scaffolded capability stubs write the embedder's own tools.)
 *
 * The stamp changes no decision: for each stamped tool, every gate (the table of `approval-gate-source.test.ts`) decides
 * its call the same with and without the identity, which is the tool exactly as bc7d7e5b9 built it (the stamp adds only
 * the identity; a JSON copy drops it and keeps the rest).
 *
 * Four of Omega's CLI tools with `local` provenance declare `readOnly: false` and are NOT stamped: `remember`, `forget`,
 * `start_background_task` and `request_background_merge`. For them the identity would change one gate: `omega web`
 * approves Omega's own non-command tools ("Sandbox-governed web tool.") and refuses a tool defined in code that does
 * not declare itself read-only. `omega web` never mounts them, but the ruling keeps every decision as it was, so they
 * keep `local` provenance only (the last case measures that row).
 *
 * The reasons are the same too, but for omega web's: it approves both, Omega's own tool as "Sandbox-governed web tool." and
 * the unstamped tool as a read ("Read-only <name>: a tool defined in code that declares itself read-only."). The
 * runtime never sends these tools to omega web's gate anyway (`approval: { mode: "never" }`), and omega web mounts none.
 *
 * Lead ruling 224 (1): `schedule_task` (the full-screen terminal mounts it) and core's `forge_tool` and `improve_tool`
 * (the runtime registers them when the chat passes `--forge-tools`) carry the built-in identity of their name too, with
 * no provenance, and are never read-only. Before (26f147713) they carried neither, so every gate read them as tools with
 * no known source. The last case prints each gate's cell and reason for the three, without the identity (26f147713's
 * tool) and with it, and pins the one cell that changes: omega web's, which refused them and now approves them as
 * Omega's own tools ("Sandbox-governed web tool."). That answer widens no access, because no call of the three reaches
 * omega web's gate: omega web mounts none of them (the case reads its `/api/tools`), and `forge_tool` and `improve_tool`
 * (risk `medium`, no approval policy) reach no gate below the `high` threshold at all.
 *
 * Red at bc7d7e5b9: the identity case fails (no tool carries it), and the decision case fails only on omega web's
 * reason; the table it prints first (each gate's cell and reason, as each tool is built) is the one to compare with
 * this commit's. The readOnly: false case passes at both. Red at 26f147713: the last case fails at its first identity
 * assertion (`schedule_task` has none).
 */
import { describe, expect, it } from "vitest";
import {
  builtInToolIdentity, createForgeTool, createImproveTool, type LocalSandbox, type SandboxRunCommand, type ToolAnnotations,
  type ToolApprovalDecision, type ToolApprovalRequest, type ToolDefinition, withBuiltInToolIdentity
} from "@omega/core";
import { inspectBeforeApproval, makeChatApproveTool, planModeApprovalRequirement } from "./approval-gate.js";
import { approvalToolSource, countsAsReadOnlyTool } from "./approval-tool-source.js";
import { createScheduleTaskTool } from "./schedule-tool.js";
import { unattendedReducedTrustDecision, RE_DECIDE_WITH_OMEGA_CHAT } from "./unattended-trust-gate.js";
import { enforceDeclinedWrites } from "./declined-write-gate.js";
import { createWebApprovalHandler } from "../web-approval-gate.js";
import { createWebChatServer } from "../web-command.js";
import type { ChatPermissionMode } from "./operator-state.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";
import { createFrameworkStatusTool } from "./framework-status/tool.js";
import { createOrganismStatusTool } from "./organism-status/tool.js";
import { createSafetyStatusTool } from "./safety-status/tool.js";
import { createSocietyStatusTool } from "./society-status/tool.js";
import { createWorkflowStatusTool } from "./workflow-status/tool.js";
import { createToolingStatusTool } from "./tooling-status/tool.js";
import { createHarnessStatusTool } from "./harness-status/tool.js";
import { createMemoryStatusTool } from "./memory-status/tool.js";
import { createRealtimeStatusTool } from "./realtime-status/tool.js";
import { createComponentStatusTool } from "./component-status/tool.js";
import { createTaskTreeStatusTool } from "./task-tree-status/tool.js";
import { createBackgroundTaskInspectionTool } from "./background-task-inspection/tool.js";
import { createTaskTreeReceiptsTool } from "./task-tree-receipts/tool.js";
import { createTaskTreePlannerTool } from "./task-tree-tool.js";
import { createChatMemoryTools } from "./memory-tools.js";
import { createSessionSearchTool } from "./session-search.js";
import { chatSearchTool } from "./agent-runtime.js";
import { createCandidateResolutionSubmissionTools } from "./candidate-resolution-submission-tool.js";
import { createBackgroundTaskTool } from "./background-task-tool.js";
import { createBackgroundMergeRequestTool } from "./background-merge-request-tool.js";

const stub = {} as never;
const memoryTools = createChatMemoryTools(stub);
const candidateTools = createCandidateResolutionSubmissionTools({
  generationToken: "turn-a",
  runtimeContract: {
    sourceRepresentation: true, completePeriodPanel: true, collectionCardinality: true, collectionOutputMode: "aggregate",
    coherentRatioGranularity: true, expectedCollectionArity: 4, expectedPeriodCount: 3
  },
  sink: {}
});
const named = (tools: readonly ToolDefinition[], name: string): ToolDefinition => {
  const found = tools.find((t) => t.name === name);
  if (found === undefined) throw new Error(`no tool ${name}`);
  return found;
};

/** Every stamped tool, from its real constructor, with the arguments a model would send it. */
const STAMPED: readonly { readonly tool: ToolDefinition; readonly args: Record<string, unknown> }[] = [
  { tool: createFrameworkStatusTool(stub), args: {} },
  { tool: createOrganismStatusTool(stub), args: {} },
  { tool: createSafetyStatusTool(stub), args: {} },
  { tool: createSocietyStatusTool(stub), args: {} },
  { tool: createWorkflowStatusTool(stub), args: {} },
  { tool: createToolingStatusTool(stub), args: {} },
  { tool: createHarnessStatusTool(stub), args: {} },
  { tool: createMemoryStatusTool(stub), args: {} },
  { tool: createRealtimeStatusTool(stub), args: {} },
  { tool: createComponentStatusTool(stub), args: {} },
  { tool: createTaskTreeStatusTool(stub), args: {} },
  { tool: createBackgroundTaskInspectionTool(stub), args: {} },
  { tool: createTaskTreeReceiptsTool(stub), args: {} },
  { tool: createTaskTreePlannerTool(stub), args: { task: "audit the repo" } },
  { tool: named(memoryTools, "recall"), args: { query: "deploy" } },
  { tool: createSessionSearchTool(stub), args: { query: "deploy" } },
  { tool: chatSearchTool(), args: { query: "TODO" } },
  { tool: candidateTools.candidate, args: {} },
  { tool: candidateTools.unresolved, args: {} }
];
const KEPT_LOCAL: readonly { readonly tool: ToolDefinition; readonly args: Record<string, unknown> }[] = [
  { tool: named(memoryTools, "remember"), args: { fact: "x" } },
  { tool: named(memoryTools, "forget"), args: { query: "x" } },
  { tool: createBackgroundTaskTool(async () => stub), args: { task: "x" } },
  { tool: createBackgroundMergeRequestTool(stub), args: { taskId: "x" } }
];

// ---------------------------------------------------------------------------------------------------------------------
// The gates of `approval-gate-source.test.ts`, each with a sandbox whose own verdict a gate reads.

function inspectCommand(spawn: SandboxRunCommand) {
  const line = [spawn.command, ...(spawn.args ?? [])].join(" ");
  if (line.includes(".env")) return { refusal: "the path .env is protected by this sandbox's policy", unresolved: [] };
  if (/(^|[\s;&|])rm(\s|$)/.test(line)) return { unresolved: [{ factor: "confined_file_delete" as const, detail: "rm in a confined shell" }] };
  return { unresolved: [] };
}
const sandbox = { root: "/work", async readFile(): Promise<string> { return "before"; }, inspectCommand } as unknown as LocalSandbox;
/** 0 runs unasked, 1 asks (the answer here is no), 2 refused before anyone is asked. */
type Strictness = 0 | 1 | 2;
/** Each gate's reason, in gate order, for the row being built (a card's command when it asked). */
let reasons: string[] = [];
const strictness = (decision: ToolApprovalDecision, cards: readonly string[]): Strictness => {
  reasons.push(cards.length > 0 ? `card: ${cards.join(" | ")}` : String(decision.reason ?? ""));
  return cards.length > 0 ? 1 : decision.approved ? 0 : 2;
};
async function chat(mode: ChatPermissionMode, call: ToolApprovalRequest, trusted = true): Promise<Strictness> {
  const cards: string[] = [];
  const io = { confirm: async (card: ChatConfirmRequest) => { cards.push(card.command); return false; }, stdout: { write: () => true } } as unknown as ChatCommandIo;
  const gate = makeChatApproveTool(io, true, sandbox, false, () => [], undefined, undefined, () => mode, undefined, () => trusted, () => "auto", () => true);
  return strictness(await gate(call), cards);
}
async function web(call: ToolApprovalRequest, trusted: boolean): Promise<Strictness> {
  return strictness(await createWebApprovalHandler({ trustAllowsAutoApprovals: () => trusted, inspect: (r) => inspectBeforeApproval(sandbox, r) })(call), []);
}
function planPosture(call: ToolApprovalRequest): Strictness {
  const t = { name: call.toolName, description: "", inputSchema: { type: "object" }, ...(call.annotations !== undefined ? { annotations: call.annotations } : {}), execute: async () => ({}) } as ToolDefinition;
  const requirement = planModeApprovalRequirement(() => "plan")(t, { id: "c", name: call.toolName, arguments: call.arguments });
  reasons.push(requirement === undefined ? "" : JSON.stringify(requirement));
  return requirement !== undefined ? 2 : 0;
}
async function declinedWrites(call: ToolApprovalRequest): Promise<Strictness> {
  const cards: string[] = [];
  const io = { confirm: async (card: ChatConfirmRequest) => { cards.push(card.command); return false; }, stdout: { write: () => true } } as unknown as ChatCommandIo;
  const gate = enforceDeclinedWrites({ approveTool: makeChatApproveTool(io, true, sandbox, false, () => [], undefined, undefined, () => "auto-edit"), declinedWritePaths: ["/work/notes.txt"], workspaceRoot: "/work", permissionMode: () => "auto-edit" });
  return strictness(await gate(call, undefined), cards);
}
const GATES: Record<string, (call: ToolApprovalRequest) => Promise<Strictness>> = {
  "chat default": (call) => chat("default", call),
  "chat auto-edit": (call) => chat("auto-edit", call),
  "chat plan (the gate)": (call) => chat("plan", call),
  "chat full-access": (call) => chat("full-access", call),
  "chat default, reduced directory": (call) => chat("default", call, false),
  "plan mode (the runtime posture)": async (call) => planPosture(call),
  "omega web": (call) => web(call, true),
  "omega web, reduced directory": (call) => web(call, false),
  "unattended surfaces, reduced directory": async (call) => strictness(unattendedReducedTrustDecision({ request: call, trustAllowsAutoApprovals: false, hint: RE_DECIDE_WITH_OMEGA_CHAT }) ?? { approved: true }, []),
  "declined-write ledger (auto-edit)": (call) => declinedWrites(call)
};

const request = (name: string, args: Record<string, unknown>, annotations: ToolAnnotations | undefined): ToolApprovalRequest => ({
  id: `a-${name}`, callId: `c-${name}`, toolName: name, arguments: args as ToolApprovalRequest["arguments"], reason: "approval policy",
  ...(annotations?.risk !== undefined ? { risk: annotations.risk } : {}),
  ...(annotations !== undefined ? { annotations } : {})
});
/** The annotations without the identity (a JSON copy drops it): the tool as bc7d7e5b9 built it. */
const withoutIdentity = (annotations: ToolAnnotations | undefined): ToolAnnotations | undefined =>
  annotations === undefined ? undefined : (JSON.parse(JSON.stringify(annotations)) as ToolAnnotations);
async function rowWithReasons(name: string, args: Record<string, unknown>, annotations: ToolAnnotations | undefined): Promise<{ cells: string; reasons: string[] }> {
  const cells: Strictness[] = [];
  reasons = [];
  for (const gate of Object.values(GATES)) cells.push(await gate(request(name, args, annotations)));
  return { cells: cells.join(" "), reasons };
}
async function row(name: string, args: Record<string, unknown>, annotations: ToolAnnotations | undefined): Promise<string> {
  return (await rowWithReasons(name, args, annotations)).cells;
}

describe("lead ruling 183 (Q12): Omega's own read-only CLI tools carry the built-in identity of their name", () => {
  it("each stamped tool carries the identity of its own name and keeps its local provenance and read-only declaration", () => {
    expect(STAMPED.map(({ tool }) => tool.name)).toEqual([
      "framework_status", "organism_status", "safety_status", "society_status", "workflow_status", "tooling_status",
      "harness_status", "memory_status", "realtime_status", "component_status", "inspect_task_tree",
      "inspect_background_tasks", "task_tree_receipts", "plan_task_tree", "recall", "session_search", "file_search",
      "submit_candidate_resolution", "submit_unresolved_candidate_resolution"
    ]);
    for (const { tool } of STAMPED) {
      expect(builtInToolIdentity(tool.annotations), tool.name).toBe(tool.name);
      expect(tool.annotations?.provenance?.kind, tool.name).toBe("local");
      expect(tool.annotations?.readOnly, tool.name).toBe(true);
    }
  });

  it("the gates' decisions for each are the same rows as at bc7d7e5b9 (the same tool without the identity), in all ten gates", async () => {
    const webGate = Object.keys(GATES).indexOf("omega web");
    const measured: { tool: ToolDefinition; stamped: Awaited<ReturnType<typeof rowWithReasons>>; before: Awaited<ReturnType<typeof rowWithReasons>> }[] = [];
    for (const { tool, args } of STAMPED) {
      measured.push({ tool, stamped: await rowWithReasons(tool.name, args, tool.annotations), before: await rowWithReasons(tool.name, args, withoutIdentity(tool.annotations)) });
    }
    // The table as each tool is built (printed first, so a run at bc7d7e5b9 prints its own rows to compare).
    const rows = measured.map(({ tool, stamped }) => `${tool.name} | ${stamped.cells} | ${stamped.reasons.join(" ; ")}`);
    console.log(`RULING183Q12TABLE gates: ${Object.keys(GATES).join(" ; ")}\n${rows.join("\n")}`);
    for (const { tool, stamped, before } of measured) {
      expect(stamped.cells, tool.name).toBe(before.cells);
      // Every gate runs a read-only tool's call unasked.
      expect(stamped.cells, tool.name).toBe(Object.keys(GATES).map(() => 0).join(" "));
      // The reasons are the same in every gate but omega web's, which approves both: Omega's own non-command tool there
      // is "Sandbox-governed web tool.", and the same tool read as one defined in code was approved as a read.
      stamped.reasons.forEach((reason, index) => {
        if (index !== webGate) expect(reason, `${tool.name} @ ${Object.keys(GATES)[index]}`).toBe(before.reasons[index]);
      });
      expect([before.reasons[webGate], stamped.reasons[webGate]], tool.name).toEqual([
        `Read-only ${tool.name}: a tool defined in code that declares itself read-only.`,
        "Sandbox-governed web tool."
      ]);
    }
  });

  it("the four that declare readOnly: false keep local provenance only: the identity would change omega web's row from refused to approved", async () => {
    expect(KEPT_LOCAL.map(({ tool }) => tool.name)).toEqual(["remember", "forget", "start_background_task", "request_background_merge"]);
    const webGate = Object.keys(GATES).indexOf("omega web");
    for (const { tool, args } of KEPT_LOCAL) {
      expect(builtInToolIdentity(tool.annotations), tool.name).toBeUndefined();
      expect(tool.annotations?.provenance?.kind, tool.name).toBe("local");
      expect(tool.annotations?.readOnly, tool.name).toBe(false);
      const asToday = (await row(tool.name, args, tool.annotations)).split(" ");
      const ifStamped = (await row(tool.name, args, withBuiltInToolIdentity(tool.name, tool.annotations!))).split(" ");
      expect(asToday[webGate], tool.name).toBe("2");
      expect(ifStamped[webGate], tool.name).toBe("0");
      expect(ifStamped.filter((cell, index) => cell !== asToday[index]), tool.name).toEqual(["0"]);
    }
  });

  it("lead ruling 224 (1): schedule_task, forge_tool and improve_tool carry the identity of their name and are never read-only", async () => {
    const forge = { forge: async () => stub, runHealthPass: async () => stub, unhealthyTools: () => [] } as never;
    const three: readonly { readonly tool: ToolDefinition; readonly args: Record<string, unknown> }[] = [
      { tool: createScheduleTaskTool(async () => stub), args: { when: "in 5m", prompt: "check the build" } }, // the full-screen terminal's
      { tool: createForgeTool({ forge }), args: { capability: "parse a CSV file", reason: "no CSV tool" } }, // core's runtime registers these two
      { tool: createImproveTool({ forge }), args: {} } //                                                   when the chat passes --forge-tools
    ];
    expect(three.map(({ tool }) => tool.name)).toEqual(["schedule_task", "forge_tool", "improve_tool"]);
    const rows: string[] = [];
    for (const { tool, args } of three) {
      expect(builtInToolIdentity(tool.annotations), tool.name).toBe(tool.name);
      expect(tool.annotations?.provenance, tool.name).toBeUndefined();
      expect(tool.annotations?.readOnly, tool.name).toBe(false);
      expect(approvalToolSource(request(tool.name, {}, tool.annotations)), tool.name).toBe("built-in");
      expect(countsAsReadOnlyTool(tool), tool.name).toBe(false);
      const stamped = await rowWithReasons(tool.name, args, tool.annotations);
      const before = await rowWithReasons(tool.name, args, withoutIdentity(tool.annotations));
      rows.push(`${tool.name} before | ${before.cells} | ${before.reasons.join(" ; ")}`, `${tool.name} after | ${stamped.cells} | ${stamped.reasons.join(" ; ")}`);
    }
    console.log(`RULING224TABLE gates: ${Object.keys(GATES).join(" ; ")}\n${rows.join("\n")}`);
    // The table: 0 runs unasked, 1 asks, 2 refused before anyone is asked. Only omega web's cell changes, for each.
    const webGate = Object.keys(GATES).indexOf("omega web");
    for (const { tool, args } of three) {
      const before = await rowWithReasons(tool.name, args, withoutIdentity(tool.annotations));
      const after = await rowWithReasons(tool.name, args, tool.annotations);
      expect(before.cells, tool.name).toBe("1 1 2 0 1 2 2 2 2 1");
      expect(after.cells, tool.name).toBe("1 1 2 0 1 2 0 2 2 1");
      after.reasons.forEach((reason, index) => {
        if (index !== webGate) expect(reason, `${tool.name} @ ${Object.keys(GATES)[index]}`).toBe(before.reasons[index]);
      });
      expect([before.reasons[webGate], after.reasons[webGate]], tool.name).toEqual([
        `Denied: ${tool.name} is not one of Omega's own tools, and it is a tool with no known source that does not declare itself read-only; web is non-interactive, so it cannot ask.`,
        "Sandbox-governed web tool."
      ]);
    }
    // No call of the three reaches that cell: omega web mounts none of them.
    const handle = await createWebChatServer({ backend: "echo" });
    try {
      const listed = ((await (await fetch(`${handle.url}/api/tools`, { headers: { cookie: handle.cookie } })).json()) as { tools: { name: string }[] }).tools.map((t) => t.name);
      expect(listed).toContain("file_read");
      expect(listed.filter((name) => ["schedule_task", "forge_tool", "improve_tool"].includes(name))).toEqual([]);
    } finally {
      await handle.close();
    }
  }, 60_000);
});
