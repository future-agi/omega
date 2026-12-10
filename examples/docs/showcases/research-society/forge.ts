// The society's tool forge. A researcher that lacks a tool calls `forge_tool`; a policy decides
// which tools may be forged at all; the code writer (the same model) writes the tool and its
// tests; and the promotion kernel admits it only when it reaches known answers that the crew had
// no other way to reach. Every decision goes to the harness's ledger, next to the claims.
import {
  RuntimeToolForge,
  compileForgedToolDefinition,
  createForgeGovernedAdmission,
  createIterativeCodegenFromProvider,
  type ExecutePort,
  type ForgeAdmissionProbePlan,
  type ForgedToolRecord,
  type ForgedToolStore,
  type HarnessHandle,
  type ModelProvider,
  type ToolApprovalHandler,
  type ToolCapabilityGap
} from "@omega/core";

// (1) Who may forge what, and which forged tools may run: arithmetic, yes; anything else, no. A person could
// answer here instead.
export const forgeReview = {
  approvalRequired: (tool: { name: string } | undefined) =>
    tool?.name === "forge_tool" || tool?.name === "improve_tool"
      ? "New code needs review."
      : undefined,
  approveTool: ((request) => {
    const reviewerId = "forge-policy";
    if (request.annotations?.metadata?.["forged"] === true) { // a forged tool asks before every call
      return /percent|ratio|average|sum/i.test(request.toolName)
        ? { approved: true, reviewerId }
        : { approved: false, reason: "Only arithmetic tools may run here.", reviewerId };
    }
    const capability = String(request.arguments.capability ?? "");
    return request.toolName === "forge_tool" && /percent|ratio|average|sum/i.test(capability)
      ? { approved: true, reviewerId }
      : { approved: false, reason: "Only arithmetic tools may be forged here.", reviewerId };
  }) satisfies ToolApprovalHandler
};

// (2) Known answers a percent-change tool must reach. Without the tool, the crew reaches none.
export const PERCENT_CHANGE_PROBES = [
  { id: "1.31 to 0.92 is -29.8%", from: 1.31, to: 0.92, expected: -29.8 },
  { id: "80 to 100 is +25%", from: 80, to: 100, expected: 25 },
  { id: "8 to 6 is -25%", from: 8, to: 6, expected: -25 }
];

const numbersIn = (value: unknown): number[] =>
  typeof value === "number" ? [value]
    : value !== null && typeof value === "object" ? Object.values(value).flatMap(numbersIn) : [];

export function measurePercentChange(candidate: ForgedToolRecord, gap: ToolCapabilityGap):
  ForgeAdmissionProbePlan | undefined {
  if (!/percent/i.test(gap.capability)) return undefined; // (3)
  const [from, to] = Object.keys(candidate.inputSchemaProperties); // (4)
  const tool = compileForgedToolDefinition(candidate);
  if (tool === null || from === undefined || to === undefined) return undefined;
  const withTool: ExecutePort = async (script) => {
    const probe = PERCENT_CHANGE_PROBES.find((p) => p.id === script)!;
    const output = await tool.execute({ [from]: probe.from, [to]: probe.to }, {} as never);
    const reached = numbersIn(output).some((n) => Math.abs(n - probe.expected) < 0.05);
    return { exitCode: reached ? 0 : 1, stdout: "", stderr: "" };
  };
  const withoutTool: ExecutePort = async () => ({ exitCode: 1, stdout: "", stderr: "" });
  return {
    probes: PERCENT_CHANGE_PROBES.map((p) => ({ id: p.id, script: p.id })),
    executeWith: withTool,
    executeWithout: withoutTool
  };
}

// (5) One forge per member, over one store the whole society shares.
export function createSocietyForge(parts: {
  provider: ModelProvider;
  harness: HarnessHandle;
  store: ForgedToolStore;
  member: string;
}) {
  return new RuntimeToolForge({
    codegen: createIterativeCodegenFromProvider(parts.provider, {
      id: "tool-writer",
      name: "Tool writer",
      instructions: "Write small, pure JavaScript tools with tests.",
      model: parts.provider.id
    }),
    store: parts.store,
    maxForgesPerRun: 1,
    governedAdmission: createForgeGovernedAdmission({
      deps: { ledger: parts.harness.os.promotion.ledger }, // (6)
      forgedByAgentId: parts.member,
      buildProbePlan: measurePercentChange
    })
  });
}
