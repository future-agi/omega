import {
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaDelegatedWorkArtifactRecordCreateInput,
  type OmegaInteractiveWorkerSession,
  type OmegaInteractiveWorkerSessionEval
} from "@omega/core";

export type CodeWorkerEvalRecordSaver = (
  input: OmegaDelegatedWorkArtifactRecordCreateInput
) => Promise<OmegaDelegatedWorkArtifactRecord>;

export function codeWorkerEvalRecordInput(input: {
  readonly args: readonly string[];
  readonly record: OmegaDelegatedWorkArtifactRecord;
  readonly session: OmegaInteractiveWorkerSession;
  readonly evaluation: OmegaInteractiveWorkerSessionEval;
}): OmegaDelegatedWorkArtifactRecordCreateInput {
  return {
    ...((valueAfter(input.args, "--eval-record-id") ?? valueAfter(input.args, "--evaluation-record-id")) !== undefined
      ? { id: (valueAfter(input.args, "--eval-record-id") ?? valueAfter(input.args, "--evaluation-record-id"))! }
      : {}),
    artifact: input.evaluation,
    source: valueAfter(input.args, "--source") ?? "omega-cli:code-worker-eval",
    tags: uniqueText([
      "code-worker",
      "interactive-worker-session-eval",
      "worker-session-eval",
      input.session.sessionId,
      ...valuesAfter(input.args, "--tag")
    ]),
    metadata: {
      source: "omega-cli",
      surface: "code-worker-eval",
      interactiveSessionRecordId: input.record.id,
      interactiveSessionReceiptId: input.session.receiptId
    }
  };
}

export async function maybeSaveCodeWorkerEvalRecord(input: {
  readonly saveEvalRecord: boolean;
  readonly saveRecord: CodeWorkerEvalRecordSaver;
  readonly args: readonly string[];
  readonly record: OmegaDelegatedWorkArtifactRecord;
  readonly session: OmegaInteractiveWorkerSession;
  readonly evaluation: OmegaInteractiveWorkerSessionEval;
}): Promise<OmegaDelegatedWorkArtifactRecord | undefined> {
  return input.saveEvalRecord
    ? input.saveRecord(codeWorkerEvalRecordInput({
        args: input.args,
        record: input.record,
        session: input.session,
        evaluation: input.evaluation
      }))
    : undefined;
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
