/**
 * A managed task context for the harvest tests with REAL parts: a real content-addressed artifact store,
 * a real workspace directory, and a verifier that actually runs the receipt's host command (the same
 * realization a daemon performs), so a passed receipt means the bytes on disk really hash to the digest.
 */

import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createArtifactFs, type ArtifactFS } from "../../../../harness-os-artifact-fs.js";
import type { ManagedTaskExecutionContext, ManagedVerifyInput, TaskStepResult } from "../../types.js";

export interface HarvestFixture {
  readonly ctx: ManagedTaskExecutionContext;
  readonly committed: TaskStepResult[];
  readonly memory: { readonly kind?: string; readonly text?: string }[];
  readonly verifications: ManagedVerifyInput[];
  readonly promotions: unknown[];
}

const cleanup: string[] = [];

export async function scratchDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  cleanup.push(dir);
  return dir;
}

export async function removeScratchDirs(): Promise<void> {
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}

export async function sharedStore(): Promise<ArtifactFS> {
  return createArtifactFs({ root: await scratchDir("omega-harvest-store-") });
}

export interface FixtureInput {
  readonly rootDir: string;
  readonly artifacts: ArtifactFS | undefined;
  readonly taskId?: string;
  readonly workspaceId?: string;
  readonly hostVisible?: boolean;
  readonly verify?: (input: ManagedVerifyInput) => Promise<{ id: string; status: string }>;
}

/** Run the receipt's host argv for real: exit 0 is a passed receipt, anything else a failed one. */
async function realizeReceipt(input: ManagedVerifyInput, sequence: number): Promise<{ id: string; status: string }> {
  try {
    execFileSync(input.command[0]!, input.command.slice(1), { stdio: "ignore", timeout: 30_000 });
    return { id: `gtr-${sequence}`, status: "passed" };
  } catch {
    return { id: `gtr-${sequence}`, status: "failed" };
  }
}

export function harvestFixture(input: FixtureInput): HarvestFixture {
  const committed: TaskStepResult[] = [];
  const memory: { kind?: string; text?: string }[] = [];
  const verifications: ManagedVerifyInput[] = [];
  const promotions: unknown[] = [];
  let memoryIndex = 0;
  const ctx = {
    task: { id: input.taskId ?? "task-harvest", stepResults: [] },
    spec: { id: "agent-harvest" },
    workspace: { id: input.workspaceId ?? "workspace-harvest", rootDir: input.rootDir },
    sandbox: input.hostVisible === false
      ? { kind: "container", supportsExecWorkspaceFilesystem: true }
      : { kind: "local", supportsHostWorkspaceFilesystem: true },
    artifacts: input.artifacts,
    appendMemory: (append: { kind?: string; text?: string }) => {
      memory.push(append);
      return { id: `memory-${++memoryIndex}` };
    },
    verify: async (verifyInput: ManagedVerifyInput) => {
      verifications.push(verifyInput);
      return input.verify !== undefined ? input.verify(verifyInput) : realizeReceipt(verifyInput, verifications.length);
    },
    promoteWork: (promotion: unknown) => {
      promotions.push(promotion);
    },
    commitStep: async (step: TaskStepResult) => {
      committed.push(step);
    }
  } as unknown as ManagedTaskExecutionContext;
  return { ctx, committed, memory, verifications, promotions };
}
