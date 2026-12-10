/**
 * SocietyRuntimeOptions.memberTools: the host's tools, mounted on every member built from `workerProvider` for
 * the run of its subtask, next to its ask and adopted tools. Public `@omega/core` surface only; the members are a
 * scripted model (no model call leaves the process).
 *
 * What the tests pin:
 * - a member is offered the tools and its tool result reaches its artifact;
 * - a function gives each member the tools it returns for that member, and no other member's;
 * - a tool that needs approval runs under `memberApproval`: refused with no handler, decided by `approveTool`;
 * - a tool named like a society tool (`ask_member`) is refused before any model call;
 * - `workerCriterionVerifier` receives the member's tool results, so it can bind a criterion to them.
 */
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  canonicalJson,
  createMockDecompositionProvider,
  runSociety,
  type ModelRequest,
  type SocietyRuntimeOptions,
  type SocietyWorkerCriterionVerificationInput,
  type ToolApprovalHandler,
  type ToolDefinition,
} from "./index.js";
import { createMockEmergenceProvider, functionModel } from "./testing.js";

const CANDIDATES = [
  { id: "ana", name: "Ana", capabilities: "research gather information explore planning" },
  { id: "cy", name: "Cy", capabilities: "test verify validate critic review" },
];
const ROLES = [
  { name: "researcher", description: "research planning", required: true },
  { name: "critic", description: "test verify validate", required: true },
];
const PLAN = [
  { id: "notes", objective: "Write the release note for the version that ships next", role: "explore", dependsOn: [], successCriterion: "names the version" },
  { id: "bugs", objective: "List the bugs fixed this month", role: "review", dependsOn: [], successCriterion: "a list" },
];

const textOf = (content: ModelRequest["messages"][number]["content"]): string =>
  typeof content === "string" ? content : content.map((part) => ("text" in part ? String(part.text) : "")).join("");
const systemOf = (req: ModelRequest): string => [req.agent.instructions, ...req.messages.filter((m) => m.role === "system").map((m) => textOf(m.content))].join("\n");
const toolMessages = (req: ModelRequest): string[] => req.messages.filter((m) => m.role === "tool").map((m) => textOf(m.content));
const offeredNames = (req: ModelRequest): string[] => req.tools.map((tool) => tool.name);

/** A tool that counts its runs. */
function countingTool(name: string, annotations: ToolDefinition["annotations"], content: string): { tool: ToolDefinition; ran: () => number } {
  let ran = 0;
  return {
    tool: {
      name,
      description: `The ${name} tool.`,
      inputSchema: { type: "object", properties: {} },
      ...(annotations !== undefined ? { annotations } : {}),
      async execute() { ran += 1; return { ok: true, content }; },
    },
    ran: () => ran,
  };
}

/**
 * The owner of "notes" calls `tool` once when it is offered, then writes its note from the tool messages it got
 * back. The owner of "bugs" answers at once. Every request of a member's own subtask run is logged.
 */
function scripted(tool: string, log: ModelRequest[] = []) {
  return functionModel({
    id: "member-tools-scripted",
    respond: (req) => {
      const sys = systemOf(req);
      if (/Complete subtask notes/u.test(sys)) {
        log.push(req);
        if (offeredNames(req).includes(tool) && toolMessages(req).length === 0) {
          return { content: "", toolCalls: [{ id: `call-${tool}`, name: tool, arguments: {} }] };
        }
        return `Release note. ${toolMessages(req).join(" ")}`.trim();
      }
      if (/Complete subtask bugs/u.test(sys)) {
        log.push(req);
        return "BUGS FIXED: the upload timeout (#41).";
      }
      return "ok";
    },
  });
}

function options(model: ReturnType<typeof functionModel>, over: Partial<SocietyRuntimeOptions> = {}): SocietyRuntimeOptions {
  return {
    roles: ROLES,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider(PLAN),
    decompositionAuthority: "fixed",
    workerProvider: model,
    maxPeerRounds: 0,
    ...over,
  };
}

type SentEvent = { kind: string; message?: { to?: { id?: string }; content?: unknown; metadata?: Record<string, unknown> } };
/** The artifact the "notes" owner reported, read from the trace (its response to the coordinator). */
const notesArtifact = (result: Awaited<ReturnType<typeof runSociety>>): string => {
  for (const event of result.trace.events as readonly SentEvent[]) {
    if (event.kind === "agent.message.sent" && event.message?.to?.id === "sr-coordinator" && event.message.metadata?.["subtaskId"] === "notes") {
      return String(event.message.content);
    }
  }
  return "";
};

describe("SocietyRuntimeOptions.memberTools", () => {
  it("a workerProvider member calls a memberTools tool and its result reaches the artifact", async () => {
    const lookup = countingTool("lookup_version", { readOnly: true }, "Version 2.4.0 ships next.");
    const log: ModelRequest[] = [];
    const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "member-tools-lookup" }, options(scripted("lookup_version", log), {
      memberTools: [lookup.tool],
    }));

    const notesRequests = log.filter((req) => /Complete subtask notes/u.test(systemOf(req)));
    expect(notesRequests.length).toBeGreaterThan(0);
    expect(offeredNames(notesRequests[0]!)).toContain("lookup_version");
    expect(lookup.ran()).toBe(1);
    expect(notesArtifact(result)).toContain("2.4.0");
    // The member is told it has tools, not that it has none.
    expect(systemOf(notesRequests[0]!)).not.toContain("You have no tools");
    expect(result.status).toBe("completed");
  });

  it("a per-member function gives each member only its own tools", async () => {
    const asked: { readonly id: string; readonly role?: string; readonly subtaskId: string }[] = [];
    const log: ModelRequest[] = [];
    const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "member-tools-own" }, options(scripted("none", log), {
      memberTools: (member) => {
        asked.push(member);
        return [countingTool(`${member.id}_notebook`, { readOnly: true }, `${member.id}'s notes`).tool];
      },
    }));

    const lanes = (result.subtaskExecution ?? []).map((lane) => `${lane.assignee}:${lane.subtaskId}`).sort();
    expect(lanes).toHaveLength(2);
    expect(asked.map((member) => `${member.id}:${member.subtaskId}`).sort()).toEqual(lanes);
    expect(asked.every((member) => typeof member.role === "string" && member.role.length > 0)).toBe(true);
    for (const id of new Set(asked.map((member) => member.id))) {
      const own = log.filter((req) => systemOf(req).includes(`You are agent ${id}.`));
      expect(own.length).toBeGreaterThan(0);
      for (const req of own) {
        const notebooks = offeredNames(req).filter((name) => name.endsWith("_notebook"));
        expect(notebooks).toEqual([`${id}_notebook`]);
      }
    }
  });

  it("a write tool with memberApproval unset is refused and never executes", async () => {
    const remove = countingTool("delete_records", { readOnly: false, destructive: true }, "deleted");
    const log: ModelRequest[] = [];
    await runSociety("Ship the release note", CANDIDATES, { societyId: "member-tools-refused" }, options(scripted("delete_records", log), {
      memberTools: [remove.tool],
    }));

    const notesRequests = log.filter((req) => /Complete subtask notes/u.test(systemOf(req)));
    // The tool is offered and called, and the runtime's approval gate refuses the call.
    expect(offeredNames(notesRequests[0]!)).toContain("delete_records");
    expect(notesRequests.length).toBeGreaterThan(1);
    expect(toolMessages(notesRequests[1]!).join(" ")).toContain("no approval handler is configured");
    expect(remove.ran()).toBe(0);
  });

  it("memberApproval approveTool decides a non-readOnly member tool", async () => {
    const write = countingTool("write_changelog", { readOnly: false, risk: "medium" }, "changelog written");
    const approveTool = vi.fn<ToolApprovalHandler>(async () => ({ approved: true, reason: "the lead approves" }));
    const log: ModelRequest[] = [];
    const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "member-tools-approved" }, options(scripted("write_changelog", log), {
      memberTools: [write.tool],
      memberApproval: { approveTool, approvalRiskThreshold: "medium" },
    }));

    const notesRequests = log.filter((req) => /Complete subtask notes/u.test(systemOf(req)));
    expect(offeredNames(notesRequests[0]!)).toContain("write_changelog");
    // The lead's threshold made the call need approval, and the lead's handler decided it.
    expect(approveTool).toHaveBeenCalledTimes(1);
    expect(approveTool.mock.calls[0]?.[0].toolName).toBe("write_changelog");
    expect(write.ran()).toBe(1);
    expect(notesArtifact(result)).toContain("changelog written");
  });

  it("a memberTools name that collides with ask_member throws before planning", async () => {
    const clash = countingTool("ask_member", { readOnly: true }, "not a colleague");
    const model = scripted("ask_member");
    const run = runSociety("Ship the release note", CANDIDATES, { societyId: "member-tools-clash" }, options(model, {
      // The worker model also plans here, so a planning call would show on model.calls.
      decompositionProvider: model,
      decompositionAuthority: "planner",
      memberTools: [clash.tool],
    }));
    await expect(run).rejects.toBeInstanceOf(TypeError);
    await expect(run).rejects.toThrow(/ask_member/u);
    expect(model.calls).toBe(0);
    expect(clash.ran()).toBe(0);
  });

  it("workerCriterionVerifier sees member tool evidence", async () => {
    const lookup = countingTool("lookup_version", { readOnly: true }, "Version 2.4.0 ships next.");
    const seen: SocietyWorkerCriterionVerificationInput[] = [];
    const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "member-tools-verified" }, options(scripted("lookup_version"), {
      memberTools: [lookup.tool],
      workerCriterionVerifier: (input) => {
        seen.push(input);
        const evidence = (input.toolResults ?? []).filter((toolResult) => toolResult.name === "lookup_version" && toolResult.ok);
        return evidence.length > 0
          ? {
              satisfied: true,
              evidence: evidence.map((toolResult) => ({
                toolResultId: toolResult.id,
                toolName: toolResult.name,
                resultSha256: createHash("sha256").update(canonicalJson(toolResult.content)).digest("hex"),
              })),
              reason: "the version lookup returned the version",
            }
          : { satisfied: false, evidence: [], reason: "no version lookup ran" };
      },
    }));

    const notesInput = seen.find((input) => input.subtaskId === "notes");
    expect(notesInput?.toolResults?.map((toolResult) => [toolResult.name, toolResult.ok])).toEqual([["lookup_version", true]]);
    expect(canonicalJson(notesInput?.toolResults?.[0]?.content ?? null)).toContain("2.4.0");
    const receipt = result.criterionVerificationReceipts?.find((entry) => entry.subtaskId === "notes");
    expect(receipt?.status).toBe("verified");
    expect(receipt?.evidence.map((entry) => entry.toolName)).toEqual(["lookup_version"]);
    // A member with no tool call hands the verifier an empty list.
    expect(seen.find((input) => input.subtaskId === "bugs")?.toolResults).toEqual([]);
  });

  it("a member with memberTools is not told that nothing can be run", async () => {
    // A fixed plan whose "notes" lane asks for a run: the planner marks it execution-dependent.
    const runPlan = [
      { id: "notes", objective: "Run the test suite and report failures", role: "explore", dependsOn: [], successCriterion: "lists the failures" },
      { id: "bugs", objective: "List the bugs fixed this month", role: "review", dependsOn: [], successCriterion: "a list" },
    ];
    const nothingRuns = "no member of this society can run anything";

    // Without memberTools, the member of the marked lane is told that nothing can be run.
    const withoutLog: ModelRequest[] = [];
    await runSociety("Check the release", CANDIDATES, { societyId: "member-tools-run-none" }, options(scripted("run_tests", withoutLog), {
      decompositionProvider: createMockDecompositionProvider(runPlan),
    }));
    const withoutRequests = withoutLog.filter((req) => /Complete subtask notes/u.test(systemOf(req)));
    expect(withoutRequests.length).toBeGreaterThan(0);
    expect(systemOf(withoutRequests[0]!)).toContain(nothingRuns);

    // With memberTools, the same member is offered the tool and is not told that nothing can be run.
    const runTests = countingTool("run_tests", { readOnly: true }, "12 passed, 0 failed.");
    const log: ModelRequest[] = [];
    await runSociety("Check the release", CANDIDATES, { societyId: "member-tools-run-tests" }, options(scripted("run_tests", log), {
      decompositionProvider: createMockDecompositionProvider(runPlan),
      memberTools: [runTests.tool],
    }));
    const notesRequests = log.filter((req) => /Complete subtask notes/u.test(systemOf(req)));
    expect(notesRequests.length).toBeGreaterThan(0);
    expect(offeredNames(notesRequests[0]!)).toContain("run_tests");
    expect(systemOf(notesRequests[0]!)).not.toContain(nothingRuns);
    expect(runTests.ran()).toBe(1);
  });
});
