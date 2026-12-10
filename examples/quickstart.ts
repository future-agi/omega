import {
  agent,
  agentStep,
  checkFrameworkBundleFiles,
  contentParts,
  createFrameworkBundle,
  createOmega,
  createOmegaAppProofReleaseEvidence,
  evalSuite,
  eventPart,
  defineWorkflow,
  defineTeam,
  frameworkBundleToFiles,
  imagePart,
  jsonObjectOutput,
  jsonObjectSchema,
  outputStep,
  simulationScenario,
  teamProtocol,
  tool,
  type JsonValue,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse
} from "@omega/core";

class ToolFirstModel implements ModelProvider {
  readonly id = "tool-first";
  readonly supports = ["text", "image", "audio", "video", "file", "event"] as const;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const toolMessage = [...request.messages].reverse().find((message) => message.role === "tool");
    if (!toolMessage) {
      return {
        content: "I will check the workspace health.",
        toolCalls: [
          {
            id: "call_health",
            name: "workspace_health",
            arguments: { component: "omega-framework" }
          }
        ]
      };
    }

    if (request.agent.id === "omega-status-reporter") {
      return {
        content: JSON.stringify({
          status: "ok",
          evidence: [String(toolMessage.content)]
        })
      };
    }

    return {
      content: `Workspace check complete: ${toolMessage?.content ?? "no tool result"}`,
      learningSignals: [
        {
          kind: "procedure",
          content: "Run workspace_health before reporting framework readiness.",
          confidence: 0.8,
          tags: ["runtime", "readiness"]
        }
      ]
    };
  }
}

const workspaceHealth = tool({
  name: "workspace_health",
  description: "Reports health for a named workspace component.",
  inputSchema: jsonObjectSchema({ component: "string" }),
  async execute(input, context) {
    await context.learn({
      kind: "tool_success",
      content: `workspace_health has been verified for ${String(input.component)}.`,
      confidence: 0.76,
      source: "workspace_health",
      tags: ["workspace_health", "verification"]
    });

    return {
      component: String(input.component),
      status: "ok",
      checkedAt: new Date().toISOString()
    };
  }
});

const chiefOfStaff = agent({
  id: "omega-chief-of-staff",
  name: "Omega Chief of Staff",
  instructions: "Coordinate tools, preserve useful context, and improve from verified outcomes.",
  model: "tool-first",
  modalities: ["text", "image", "audio", "video", "file", "event"],
  tools: [workspaceHealth],
  memory: "personal",
  learning: "automatic",
  sandbox: "none"
});

const reviewer = agent({
  id: "omega-reviewer",
  name: "Omega Reviewer",
  instructions: "Review the prior result and call out the highest-risk missing evidence.",
  memory: "session",
  learning: "reviewed",
  sandbox: "none"
});

const statusReporter = agent({
  id: "omega-status-reporter",
  name: "Omega Status Reporter",
  instructions: "Check workspace health and return a compact structured status report.",
  model: "tool-first",
  tools: [workspaceHealth],
  memory: "session",
  sandbox: "none",
  output: jsonObjectOutput<{ status: string; evidence: string[] }>(
    {
      status: { enum: ["ok", "blocked"] },
      evidence: ["string"]
    },
    {
      description: "Readiness status and cited evidence.",
      parse(value: JsonValue) {
        if (!isRecord(value) || typeof value.status !== "string" || !Array.isArray(value.evidence)) {
          throw new Error("Unexpected status report.");
        }
        return {
          status: value.status,
          evidence: value.evidence.map(String)
        };
      }
    }
  )
});

const omega = createOmega({
  providers: [new ToolFirstModel()],
  agents: [chiefOfStaff, reviewer, statusReporter]
});

const demoSession = omega.session({
  userId: "local-user",
  sessionId: "demo-session",
  workspaceId: "omega-demo"
});
const output = await demoSession.run("Can this agent inspect and learn from a tool result?");

const structuredStatus = await demoSession.runJson<{ status: string; evidence: string[] }>(
  "omega-status-reporter",
  "Create a structured readiness report."
);

const team = defineTeam({
  name: "Omega Review Team",
  agents: [chiefOfStaff, reviewer],
  protocol: teamProtocol("handoff-review")
});
const teamSession = omega.session({
  sessionId: "demo-team-session",
  workspaceId: "omega-demo"
});
const teamOutput = await teamSession.runWorkflow(team, "Summarize the quickstart readiness evidence.");
const communicationReview = await teamSession.reviewCommunication(teamOutput.traceId);

const readinessGraph = defineWorkflow({
  name: "Omega Readiness Graph",
  steps: [
    agentStep("status", statusReporter),
    agentStep("review", reviewer, { inputFrom: "nodes.status.content" }),
    outputStep("final", { inputFrom: "nodes.review.content" })
  ]
});
const graphOutput = await omega.session({
  sessionId: "demo-graph-session",
  workspaceId: "omega-demo"
}).runWorkflow(readinessGraph, "Create and review a structured readiness report.");

const smokeEval = evalSuite({
  name: "Omega Quickstart App Eval",
  cases: [
    {
      input: "quickstart readiness",
      expectedOutputContains: "Workspace check complete"
    },
    {
      input: contentParts(
        "Inspect quickstart readiness evidence.",
        imagePart("https://files.example/readiness-board.png", { source: "quickstart" }),
        eventPart("operator.review", { stage: "quickstart" })
      ),
      expectedOutputContains: "Workspace check complete"
    }
  ]
});

const operatorRehearsal = simulationScenario({
  name: "Omega Quickstart Operator Rehearsal",
  persona: {
    id: "quickstart-operator",
    traits: ["operator", "release-review"]
  },
  turns: [{
    input: "Can this app run a governed rehearsal?",
    expectedOutputContains: "Workspace check complete"
  }]
});
const proofResult = await omega.prove({
  evals: [smokeEval],
  simulations: [operatorRehearsal],
  metadata: { stage: "quickstart" }
});
const proofEvidence = createOmegaAppProofReleaseEvidence(proofResult);
const smokeEvalResult = proofResult.evalResults[0]!;
const rehearsalResult = proofResult.simulationResults[0]!;
const traceFeedback = await omega.learnFromTrace(output.traceId, {
  includePassedCases: true,
  tags: ["quickstart"]
});
const traceTrendFeedback = await omega.learnFromTraceTrend({
  traceIds: [
    output.traceId,
    ...smokeEvalResult.caseResults.map((item) => item.traceId)
  ]
}, {
  includePassedCases: true,
  minOccurrences: 2,
  maxGroups: 3,
  tags: ["quickstart"]
});

const conformanceBundle = createFrameworkBundle({
  name: "Omega Quickstart Conformance",
  agents: [chiefOfStaff, reviewer, statusReporter],
  workflows: [team, readinessGraph],
  cases: [
    {
      id: "smoke",
      input: "quickstart readiness"
    }
  ]
});
const conformanceFiles = frameworkBundleToFiles(conformanceBundle, {
  basePath: ".omega/framework/quickstart"
});
const conformanceManifest = conformanceFiles.find((item) => item.kind === "manifest");
const conformanceCheck = checkFrameworkBundleFiles({
  manifest: conformanceManifest?.content,
  files: conformanceFiles.filter((item) => item.kind !== "manifest").map((item) => ({ path: item.path, content: item.content }))
});

console.log(JSON.stringify({
  output,
  structuredStatus,
  teamOutput,
  communicationReview: {
    status: communicationReview.status,
    score: communicationReview.score,
    actions: communicationReview.actions.map((action) => action.kind)
  },
  graphOutput,
  smokeEval: {
    passed: smokeEvalResult.passed,
    cases: smokeEvalResult.caseResults.length,
    traceId: smokeEvalResult.caseResults[0]?.traceId
  },
  rehearsal: {
    passed: rehearsalResult.passed,
    turns: rehearsalResult.turnResults.length,
    traceId: rehearsalResult.turnResults[0]?.traceId
  },
  proof: {
    passed: proofResult.passed,
    stoppedEarly: proofResult.stoppedEarly,
    summary: proofResult.summary,
    artifact: {
      id: proofEvidence.artifact.id,
      uri: proofEvidence.artifact.uri,
      fingerprint: proofEvidence.artifact.fingerprint
    }
  },
  traceLearning: {
    sourceKind: traceFeedback.sourceKind,
    experiences: traceFeedback.experiences.length,
    items: traceFeedback.items.length,
    trendGroups: traceTrendFeedback.traceLearningTrend?.repeatedGroups ?? 0,
    remediationActions: traceTrendFeedback.traceTrendRemediationPlan?.actions.length ?? 0
  },
  conformance: {
    agents: conformanceBundle.agentSpecs.map((item) => item.id),
    workflows: conformanceBundle.workflows.map((item) => item.id),
    evalSuites: conformanceBundle.evalSuites.map((item) => item.id),
    workflowEvalSuites: conformanceBundle.workflowEvalSuites.map((item) => item.id),
    optimizationPlans: conformanceBundle.optimizationPlans.map((item) => item.id),
    releaseArtifacts: conformanceBundle.releaseArtifacts.map((item) => item.id),
    files: conformanceFiles.map((item) => item.path),
    check: {
      passed: conformanceCheck.passed,
      errors: conformanceCheck.errors,
      warnings: conformanceCheck.warnings
    }
  }
}, null, 2));

function isRecord(value: JsonValue): value is Record<string, JsonValue> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
