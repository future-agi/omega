import {
  type JsonObject,
  type JsonValue,
  type OmegaCodeAgentSession,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaDelegatedWorkArtifactRecordCreateInput
} from "@omega/core";

export type CodeWorkerBriefCaseFileRecordSaver = (
  input: OmegaDelegatedWorkArtifactRecordCreateInput
) => Promise<OmegaDelegatedWorkArtifactRecord>;

export function codeWorkerBriefCaseFileRecordIdFromArgs(args: readonly string[]): string | undefined {
  return valueAfter(args, "--case-file-record-id")
    ?? valueAfter(args, "--case-record-id")
    ?? valueAfter(args, "--session-record-id");
}

export function shouldSaveCodeWorkerBriefCaseFileRecord(args: readonly string[]): boolean {
  return hasFlag(args, "--save-case-file")
    || codeWorkerBriefCaseFileRecordIdFromArgs(args) !== undefined;
}

export function codeWorkerBriefCaseFileRecordInput(input: {
  readonly args: readonly string[];
  readonly caseFile: OmegaCodeAgentSession;
  readonly sessionId: string;
  readonly transport: "file" | "server";
  readonly serverUrl?: string | undefined;
}): OmegaDelegatedWorkArtifactRecordCreateInput {
  const caseFileRecordId = codeWorkerBriefCaseFileRecordIdFromArgs(input.args);
  return {
    ...(caseFileRecordId !== undefined ? { id: caseFileRecordId } : {}),
    artifact: input.caseFile,
    source: valueAfter(input.args, "--case-file-source") ?? "omega-cli:code-worker-brief",
    tags: uniqueText([
      "code-agent-session",
      "code-worker",
      "continuity-brief",
      input.sessionId,
      ...valuesAfter(input.args, "--case-file-tag")
    ]),
    metadata: cleanJsonObject({
      source: "omega-cli",
      surface: "code-worker-brief",
      sessionId: input.sessionId,
      transport: input.transport,
      ...(input.serverUrl !== undefined ? { serverUrl: input.serverUrl } : {})
    })
  };
}

export async function maybeSaveCodeWorkerBriefCaseFileRecord(input: {
  readonly saveCaseFileRecord: boolean;
  readonly saveRecord: CodeWorkerBriefCaseFileRecordSaver;
  readonly args: readonly string[];
  readonly caseFile: OmegaCodeAgentSession;
  readonly sessionId: string;
  readonly transport: "file" | "server";
  readonly serverUrl?: string | undefined;
}): Promise<OmegaDelegatedWorkArtifactRecord | undefined> {
  return input.saveCaseFileRecord
    ? input.saveRecord(codeWorkerBriefCaseFileRecordInput({
        args: input.args,
        caseFile: input.caseFile,
        sessionId: input.sessionId,
        transport: input.transport,
        serverUrl: input.serverUrl
      }))
    : undefined;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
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
