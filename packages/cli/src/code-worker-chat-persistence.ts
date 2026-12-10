import type {
  OmegaDelegatedWorkArtifactRecord,
  OmegaDelegatedWorkArtifactRecordCreateInput
} from "@omega/core";
import { withDelegatedWorkArtifactStore } from "./delegated-work-artifact-store.js";
import {
  maybeSaveCodeWorkerDelegatedSessionFromRun,
  type SaveCodeWorkerDelegatedSessionFromRunInput
} from "./code-worker-delegated-session-persistence.js";
import {
  maybeCaptureCodeWorkerPatchFromRun,
  type CodeWorkerPatchCaptureFromRunInput,
  type CodeWorkerPatchCaptureFromRunResult
} from "./code-worker-patch-capture-persistence.js";
import {
  codeWorkerServerAuthFromArgs,
  codeWorkerServerUrlFromArgs,
  saveRemoteDelegatedWorkArtifactRecord,
  type CodeWorkerServerAuthIo
} from "./code-worker-server-access.js";

export interface CodeWorkerChatPersistenceTarget {
  readonly kind: "server" | "file";
  readonly storePath: string;
  readonly saveRecord: CodeWorkerChatRecordSaver;
}

export type CodeWorkerChatRecordSaver = (
  input: OmegaDelegatedWorkArtifactRecordCreateInput
) => Promise<OmegaDelegatedWorkArtifactRecord>;

export function codeWorkerChatPersistenceTargetFromArgs(
  args: readonly string[],
  io?: CodeWorkerServerAuthIo
): CodeWorkerChatPersistenceTarget | undefined {
  const serverUrl = codeWorkerServerUrlFromArgs(args);
  if (serverUrl !== undefined) {
    return {
      kind: "server",
      storePath: `${serverUrl}/delegated-work-artifacts`,
      saveRecord: (recordInput) => saveRemoteDelegatedWorkArtifactRecord(
        serverUrl,
        codeWorkerServerAuthFromArgs(args, io),
        recordInput
      )
    };
  }
  const storePath = valueAfter(args, "--store") ?? valueAfter(args, "--delegated-work-store");
  if (storePath === undefined) {
    return undefined;
  }
  return {
    kind: "file",
    storePath,
    saveRecord: (recordInput) => withDelegatedWorkArtifactStore(storePath, (store) => store.save(recordInput))
  };
}

export async function saveCodeWorkerDelegatedSessionFromRun(
  args: readonly string[],
  input: SaveCodeWorkerDelegatedSessionFromRunInput,
  io?: CodeWorkerServerAuthIo
): Promise<OmegaDelegatedWorkArtifactRecord | undefined> {
  const target = codeWorkerChatPersistenceTargetFromArgs(args, io);
  if (target === undefined) {
    return undefined;
  }
  return maybeSaveCodeWorkerDelegatedSessionFromRun({
    saveDelegatedSession: true,
    saveRecord: target.saveRecord,
    args,
    run: input
  });
}

export async function captureCodeWorkerPatchFromRun(
  args: readonly string[],
  input: CodeWorkerPatchCaptureFromRunInput,
  io?: CodeWorkerServerAuthIo
): Promise<CodeWorkerPatchCaptureFromRunResult | undefined> {
  const target = codeWorkerChatPersistenceTargetFromArgs(args, io);
  return maybeCaptureCodeWorkerPatchFromRun({
    capturePatch: hasFlag(args, "--capture-patch"),
    savePatchRecord: target !== undefined,
    saveRecord: target?.saveRecord ?? unusedRecordSaver,
    args,
    run: input
  });
}

async function unusedRecordSaver(): Promise<OmegaDelegatedWorkArtifactRecord> {
  throw new Error("No code-worker chat persistence target is configured.");
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) {
    return undefined;
  }
  const value = args[index + 1];
  return value !== undefined && value.length > 0 && !value.startsWith("--") ? value : undefined;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}
