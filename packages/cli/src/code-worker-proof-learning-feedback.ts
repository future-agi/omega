import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ContinualLearningEngine,
  FileLearningStore,
  InMemoryMemoryStore,
  createLearningArtifactPlan,
  learningArtifactPlanToJson,
  type AgentSpec,
  type JsonObject,
  type JsonValue,
  type LearningArtifactPlan,
  type LearningArtifactPlanOptions,
  type LearningExperience,
  type LearningItem,
  type OmegaCodeAgentSessionStatus
} from "@omega/core";
import { jsonString, recordStringArray } from "./code-worker-patch-integration-proof.js";

export async function maybeCaptureCodeWorkerProofLearningFeedback(input: {
  readonly args: readonly string[];
  readonly baseDir: string;
  readonly sessionId: string;
  readonly generatedAt: string;
  readonly proofStatus: "passed" | "blocked" | "attention_required";
  readonly readinessStatus: OmegaCodeAgentSessionStatus;
  readonly proofJson: JsonObject;
  readonly prototypeReadinessJson?: JsonObject | undefined;
  readonly blockers: readonly string[];
  readonly evidenceRefs: readonly string[];
}): Promise<JsonObject | undefined> {
  const learningOut = valueAfter(input.args, "--learning-out")
    ?? valueAfter(input.args, "--proof-learning-out")
    ?? valueAfter(input.args, "--code-worker-learning-out");
  const artifactPlanOut = valueAfter(input.args, "--learning-artifact-plan-out")
    ?? valueAfter(input.args, "--artifact-plan-out");
  const captureRequested = hasFlag(input.args, "--capture-learning")
    || hasFlag(input.args, "--capture-proof-learning")
    || learningOut !== undefined
    || artifactPlanOut !== undefined;
  if (!captureRequested) {
    return undefined;
  }

  const prototypeReady = input.prototypeReadinessJson !== undefined
    ? input.prototypeReadinessJson.ready === true
    : true;
  const failed = input.proofStatus !== "passed" || !prototypeReady;
  const proofId = jsonString(input.proofJson, "proofId") ?? "code-worker-proof";
  const learningStorePath = valueAfter(input.args, "--learning-store")
    ?? path.join(input.baseDir, ".omega", "learning.json");

  if (!failed) {
    const skipped = cleanJsonObject({
      protocol: "omega-code-worker-proof-learning-feedback/v0",
      status: "skipped",
      reason: "code_worker_proof_passed",
      generatedAt: input.generatedAt,
      sourceKind: "code_worker_proof",
      sourceRunId: proofId,
      sessionId: input.sessionId,
      learningStore: learningStorePath,
      learningOut,
      artifactPlanOut,
      summary: {
        experiences: 0,
        items: 0,
        artifactPlans: 0
      }
    });
    if (learningOut !== undefined) {
      await writeJsonFile(learningOut, skipped);
    }
    if (artifactPlanOut !== undefined) {
      await writeJsonFile(artifactPlanOut, { artifactPlans: [] });
    }
    return skipped;
  }

  const prototypeBlockers = input.prototypeReadinessJson !== undefined
    ? recordStringArray(input.prototypeReadinessJson, "blockers")
    : [];
  const proofBlockers = uniqueText([...input.blockers, ...prototypeBlockers]);
  const blockerText = proofBlockers.length > 0
    ? proofBlockers.join(" ")
    : "Code-worker proof or no-UI prototype readiness failed without explicit blockers.";
  const evidenceRefs = uniqueText([
    ...input.evidenceRefs,
    ...recordStringArray(input.proofJson, "evidenceRefs"),
    ...(input.prototypeReadinessJson !== undefined ? recordStringArray(input.prototypeReadinessJson, "evidenceRefs") : [])
  ]);
  const agent = codeWorkerProofLearningAgent(input.args);
  const experience: LearningExperience = {
    kind: "evaluation",
    summary: `Code-worker proof ${proofId} did not reach release-ready state. ${blockerText}`,
    outcome: "failed",
    correction: `Repair and re-run the no-UI code-worker proof until these blockers are resolved: ${blockerText}`,
    source: "code_worker_proof",
    confidence: 0.86,
    evidenceRefs,
    tags: uniqueText([
      "code-worker-proof",
      "prototype-readiness",
      "eval-feedback",
      "failed",
      "procedure",
      ...(valueAfter(input.args, "--release-id") !== undefined ? ["release"] : []),
      ...valuesAfter(input.args, "--learning-tag")
    ]),
    metadata: cleanJsonObject({
      sourceKind: "code_worker_proof",
      sourceProofId: proofId,
      sessionId: input.sessionId,
      readinessStatus: input.readinessStatus,
      proofStatus: input.proofStatus,
      prototypeReadinessStatus: jsonString(input.prototypeReadinessJson, "status"),
      reviewRequired: true,
      releaseId: valueAfter(input.args, "--release-id"),
      ownerId: valueAfter(input.args, "--owner-id"),
      failedJudges: [{
        id: "code-worker-proof-readiness",
        kind: input.proofStatus !== "passed" ? "omega.code_worker.proof" : "omega.no_ui_prototype.readiness",
        reason: blockerText,
        score: 0,
        required: true
      }],
      inputPreview: valueAfter(input.args, "--learning-input") ?? `omega code-worker proof --sandbox-root ${input.baseDir}`,
      outputPreview: preview(safeJsonStringify({
        proofStatus: input.proofStatus,
        readinessStatus: input.readinessStatus,
        prototypeReadinessStatus: jsonString(input.prototypeReadinessJson, "status"),
        blockers: proofBlockers
      }), 800)
    })
  };

  const memory = new InMemoryMemoryStore();
  const engine = new ContinualLearningEngine({
    store: new FileLearningStore(learningStorePath),
    writeMemory: (record) => memory.put(record)
  });
  const items = await engine.captureExperience(agent, experience);
  const planOptions = cleanJsonObject({
    input: valueAfter(input.args, "--learning-input") ?? `omega code-worker proof --sandbox-root ${input.baseDir}`,
    releaseId: valueAfter(input.args, "--release-id"),
    ownerId: valueAfter(input.args, "--owner-id"),
    includeOptionalArtifacts: hasFlag(input.args, "--include-optional-learning-artifacts"),
    metadata: cleanJsonObject({
      source: "omega-cli",
      sourceKind: "code_worker_proof_learning_feedback",
      proofId,
      sessionId: input.sessionId,
      tags: valuesAfter(input.args, "--learning-tag")
    })
  }) as unknown as LearningArtifactPlanOptions;
  const artifactPlans = items.map((item) => createLearningArtifactPlan(agent, item, planOptions));
  const packet = codeWorkerProofLearningFeedbackToJson({
    generatedAt: input.generatedAt,
    proofId,
    sessionId: input.sessionId,
    agent,
    experience,
    items,
    artifactPlans,
    learningStorePath,
    learningOut,
    artifactPlanOut
  });

  if (learningOut !== undefined) {
    await writeJsonFile(learningOut, packet);
  }
  if (artifactPlanOut !== undefined) {
    await writeJsonFile(artifactPlanOut, {
      artifactPlans: artifactPlans.map(learningArtifactPlanToJson)
    });
  }

  return packet;
}

function codeWorkerProofLearningFeedbackToJson(input: {
  readonly generatedAt: string;
  readonly proofId: string;
  readonly sessionId: string;
  readonly agent: AgentSpec;
  readonly experience: LearningExperience;
  readonly items: readonly LearningItem[];
  readonly artifactPlans: readonly LearningArtifactPlan[];
  readonly learningStorePath: string;
  readonly learningOut?: string | undefined;
  readonly artifactPlanOut?: string | undefined;
}): JsonObject {
  return cleanJsonObject({
    protocol: "omega-code-worker-proof-learning-feedback/v0",
    status: "captured",
    generatedAt: input.generatedAt,
    sourceKind: "code_worker_proof",
    sourceRunId: input.proofId,
    sessionId: input.sessionId,
    agentId: input.agent.id,
    learningStore: input.learningStorePath,
    learningOut: input.learningOut,
    artifactPlanOut: input.artifactPlanOut,
    experiences: [input.experience],
    items: input.items as unknown as JsonValue,
    artifactPlans: input.artifactPlans.map(learningArtifactPlanToJson),
    summary: {
      experiences: 1,
      items: input.items.length,
      artifactPlans: input.artifactPlans.length,
      reviewRequired: input.items.some((item) => item.metadata?.reviewRequired === true),
      artifactKinds: uniqueText(input.artifactPlans.flatMap((plan) => plan.items.map((item) => item.kind)))
    }
  });
}

function codeWorkerProofLearningAgent(args: readonly string[]): AgentSpec {
  const agentId = valueAfter(args, "--learning-agent-id") ?? "omega-code-worker";
  return {
    id: agentId,
    name: valueAfter(args, "--learning-agent-name") ?? "Omega Code Worker",
    instructions: "Convert blocked no-UI code-worker proof evidence into reviewed learning artifacts before changing runtime policy or model behavior.",
    model: valueAfter(args, "--learning-agent-model") ?? "code-worker",
    learning: {
      mode: "supervised",
      minConfidence: 0.55,
      scopes: ["agent"],
      reviewRequiredFor: ["procedure", "eval-feedback", "code-worker-proof"]
    }
  };
}

async function writeJsonFile(outputPath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) {
    return undefined;
  }
  return args[index + 1];
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const output: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && args[i + 1] !== undefined) {
      output.push(args[i + 1]!);
    }
  }
  return output;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function cleanJsonObject(value: Record<string, unknown>): JsonObject {
  const output: Record<string, JsonValue> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (raw === undefined) {
      continue;
    }
    output[key] = raw as JsonValue;
  }
  return output as JsonObject;
}

function uniqueText(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    output.push(trimmed);
  }
  return output;
}

function preview(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${cutForDisplay(value, maxChars)}\n[omega truncated ${value.length - maxChars} chars]`;
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutForDisplay } from "./display-cut.js";
