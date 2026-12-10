import path from "node:path";
import {
  createDelegatedWorkSession,
  type AgentReference,
  type JsonObject,
  type JsonValue,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaDelegatedWorkArtifactRecordCreateInput,
  type RunOutput
} from "@omega/core";
import type { OmegaTerminalWorkerProfile } from "@omega/code-worker-adapter";
import type { CodeWorkerMailboxBridgeResult } from "./code-worker-mailbox-bridge.js";

export interface SaveCodeWorkerDelegatedSessionFromRunInput {
  readonly now: string;
  readonly task: string;
  readonly sandboxRoot: string;
  readonly providerId: string;
  readonly output: RunOutput;
  readonly profile?: OmegaTerminalWorkerProfile;
  readonly outPath?: string;
  readonly traceOut?: string;
  readonly patchRefs?: readonly string[];
  readonly patchOut?: string;
  readonly mailboxBridge?: CodeWorkerMailboxBridgeResult;
}

export type CodeWorkerDelegatedSessionRecordSaver = (
  input: OmegaDelegatedWorkArtifactRecordCreateInput
) => Promise<OmegaDelegatedWorkArtifactRecord>;

export function codeWorkerDelegatedSessionRecordInput(
  args: readonly string[],
  input: SaveCodeWorkerDelegatedSessionFromRunInput
): OmegaDelegatedWorkArtifactRecordCreateInput {
  const recordId = valueAfter(args, "--record-id") ?? valueAfter(args, "--delegated-record-id");
  const delegatedSession = codeWorkerDelegatedWorkSession(args, input);
  return {
    ...(recordId !== undefined ? { id: recordId } : {}),
    artifact: delegatedSession,
    source: valueAfter(args, "--source") ?? "omega-cli:code-worker-chat",
    tags: uniqueText(["code-worker", "terminal-worker", "no-ui-prototype", ...valuesAfter(args, "--tag")]),
    metadata: {
      source: "omega-cli",
      surface: "code-worker-chat",
      runId: input.output.id,
      traceId: input.output.traceId
    }
  };
}

export async function maybeSaveCodeWorkerDelegatedSessionFromRun(input: {
  readonly saveDelegatedSession: boolean;
  readonly saveRecord: CodeWorkerDelegatedSessionRecordSaver;
  readonly args: readonly string[];
  readonly run: SaveCodeWorkerDelegatedSessionFromRunInput;
}): Promise<OmegaDelegatedWorkArtifactRecord | undefined> {
  return input.saveDelegatedSession
    ? input.saveRecord(codeWorkerDelegatedSessionRecordInput(input.args, input.run))
    : undefined;
}

export function codeWorkerDelegatedWorkSession(
  args: readonly string[],
  input: SaveCodeWorkerDelegatedSessionFromRunInput
): ReturnType<typeof createDelegatedWorkSession> {
  const patchRefs = uniqueText(input.patchRefs ?? []);
  const mailboxSessionRef = input.mailboxBridge !== undefined ? `omega://agent-mailbox-sessions/${input.mailboxBridge.session.id}` : undefined;
  const mailboxDeliveryRefs = input.mailboxBridge?.deliveryRefs ?? [];
  return createDelegatedWorkSession({
    sessionId: delegatedSessionIdFromRun(args, input.output.id),
    createdAt: input.now,
    updatedAt: input.now,
    status: "succeeded",
    objective: preview(input.task, 500),
    ...(valueAfter(args, "--plan-id") !== undefined ? { planId: valueAfter(args, "--plan-id")! } : {}),
    ...(valueAfter(args, "--work-item-id") !== undefined ? { workItemId: valueAfter(args, "--work-item-id")! } : {}),
    worker: agentRefFromArg(args, "--worker", { id: input.output.agentId, kind: "agent", agentId: input.output.agentId, name: "Omega Code Worker" }),
    integrator: agentRefFromArg(args, "--integrator", { id: "agent:main", kind: "agent", agentId: "main", name: "Main Agent" }),
    runtime: cleanJsonObject({
      kind: "code_worker",
      profileId: input.profile?.profileId,
      profileName: input.profile?.name,
      adapterId: input.profile?.adapterManifest.adapterId,
      metadata: cleanJsonObject({
        surface: "omega-code-worker-chat",
        runId: input.output.id,
        traceId: input.output.traceId,
        providerId: input.providerId,
        terminalWorkerProfileId: input.profile?.profileId
      })
    }) as NonNullable<Parameters<typeof createDelegatedWorkSession>[0]["runtime"]>,
    allowedTools: [
      "terminal.exec",
      "terminal.read_file",
      "terminal.write_file",
      "terminal.list_files",
      ...(input.mailboxBridge !== undefined ? ["code_worker.ask_supervisor"] : [])
    ],
    sandbox: {
      mode: "local",
      root: input.sandboxRoot,
      network: hasFlag(args, "--inherit-env") ? "egress" : "none"
    },
    successCriteria: ["Complete the requested code-worker task with focused terminal-tool evidence."],
    expectedEvidence: uniqueText([
      "code-worker run receipt",
      "runtime trace",
      "terminal tool results",
      ...(input.mailboxBridge !== undefined ? ["agent mailbox transcript"] : []),
      ...(patchRefs.length > 0 ? ["worker patch capture"] : [])
    ]),
    artifactRefs: uniqueText([
      `omega://code-worker-runs/${input.output.id}`,
      ...(input.outPath !== undefined ? [`file:${path.resolve(input.outPath)}`] : []),
      ...(input.patchOut !== undefined ? [`file:${path.resolve(input.patchOut)}`] : [])
    ]),
    transcriptRefs: uniqueText([
      `omega://runtime-sessions/${input.output.sessionId}`,
      ...(mailboxSessionRef !== undefined ? [mailboxSessionRef] : []),
      ...(input.traceOut !== undefined ? [`file:${path.resolve(input.traceOut)}`] : [])
    ]),
    evidenceRefs: uniqueText([
      `omega://traces/${input.output.traceId}`,
      `omega://code-worker-runs/${input.output.id}`,
      ...patchRefs,
      ...(mailboxSessionRef !== undefined ? [mailboxSessionRef] : []),
      ...mailboxDeliveryRefs,
      ...(input.outPath !== undefined ? [`file:${path.resolve(input.outPath)}`] : []),
      ...(input.traceOut !== undefined ? [`file:${path.resolve(input.traceOut)}`] : []),
      ...(input.patchOut !== undefined ? [`file:${path.resolve(input.patchOut)}`] : []),
      ...valuesAfter(args, "--evidence-ref")
    ]),
    ...(patchRefs.length > 0 ? { patchRefs } : {}),
    metadata: cleanJsonObject({
      source: "omega-cli",
      surface: "code-worker-chat",
      noUiPrototype: true,
      runId: input.output.id,
      traceId: input.output.traceId,
      providerId: input.providerId,
      sandboxRoot: input.sandboxRoot,
      taskPreview: preview(input.task, 500),
      taskChars: input.task.length,
      toolResults: input.output.toolResults.length,
      learningItems: input.output.learningItems.length,
      memoriesWritten: input.output.memoriesWritten.length,
      ...(patchRefs.length > 0 ? { patchRefs } : {}),
      ...(input.patchOut !== undefined ? { patchOut: path.resolve(input.patchOut) } : {}),
      ...(input.mailboxBridge !== undefined
        ? {
            mailboxSessionId: input.mailboxBridge.session.id,
            mailboxDeliveryIds: input.mailboxBridge.deliveryRefs
          }
        : {})
    })
  });
}

function delegatedSessionIdFromRun(args: readonly string[], runId: string): string {
  return valueAfter(args, "--delegated-session-id") ?? `delegated-code-worker-${runId}`;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) {
    return undefined;
  }
  const value = args[index + 1];
  return value !== undefined && value.length > 0 && !value.startsWith("--") ? value : undefined;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const output: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && args[i + 1] !== undefined && args[i + 1]!.length > 0 && !args[i + 1]!.startsWith("--")) {
      output.push(args[i + 1]!);
    }
  }
  return output;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function agentRefFromArg(args: readonly string[], flag: string, fallback: AgentReference): AgentReference {
  const id = valueAfter(args, flag);
  if (id === undefined) {
    return fallback;
  }
  const kind = valueAfter(args, `${flag}-kind`) ?? fallback.kind;
  const agentId = id.includes(":") ? id.split(":").at(-1) ?? id : id;
  return cleanJsonObject({
    id,
    kind,
    agentId,
    name: valueAfter(args, `${flag}-name`)
  }) as unknown as AgentReference;
}

function preview(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${cutForDisplay(value, maxChars)}\n[omega truncated ${value.length - maxChars} chars]`;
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

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutForDisplay } from "./display-cut.js";
