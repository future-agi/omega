// Adapter factory — one concern: benchId → the adapter + the harness options it needs.
// New bench = one folder + one case here.
//
// `harness` carries per-bench seams for createHarnessAgent: TB2 swaps the sandbox for a
// container-exec one (the whole toolkit then operates inside the task container); the toolcall
// bench registers per-task recording stubs via extraToolsFor. Every adapter also declares whether
// its task shape has a release-safe executed verifier or must stop at typed preflight.

import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { DockerSandbox, SandboxExecutedVerificationInconclusiveError } from "@omega/core";
import type {
  CreateHarnessAgentOptions
} from "../../agent/create-harness-agent.js";
import type { BenchAdapter } from "../types.js";
import { benchNotWiredMessage } from "../registry.js";
import { createCodingAdapter } from "./coding/adapter.js";
import { SMOKE_EXECUTED_CAT_GOAL, createSmokeAdapter } from "./smoke/adapter.js";
import { createTb2Adapter, tb2SandboxFor } from "./tb2/adapter.js";
import { createToolcallAdapter } from "./toolcall/adapter.js";

export interface WiredBench {
  readonly adapter: BenchAdapter;
  /** Per-bench harness seams, spread into createHarnessAgent by the CLI. */
  readonly harness: Pick<
    CreateHarnessAgentOptions,
    | "sandboxFor"
    | "executedVerifierSandboxFor"
    | "executedVerificationIsolationPolicy"
    | "extraToolsFor"
  >;
}

export const OMEGA_HARNESS_DIRECT_VERIFIER_IMAGE =
  "python:3.11-slim@sha256:e031123e3d85762b141ad1cbc56452ba69c6e722ebf2f042cc0dc86c47c0d8b3";

function releaseVerifierHarness(
  executedVerifierSandboxFor: NonNullable<CreateHarnessAgentOptions["executedVerifierSandboxFor"]>
): Pick<
  CreateHarnessAgentOptions,
  "executedVerifierSandboxFor" | "executedVerificationIsolationPolicy"
> {
  return {
    executedVerificationIsolationPolicy: "block",
    executedVerifierSandboxFor
  };
}

function assertSmokeExecutedVerifierTask(
  task: Parameters<NonNullable<CreateHarnessAgentOptions["executedVerifierSandboxFor"]>>[0],
  workdir: string
): void {
  if (task.metadata?.["benchId"] !== "smoke") {
    throw new SandboxExecutedVerificationInconclusiveError("smoke-direct-shape-unproven");
  }
  if (
    task.taskId !== "executed-cat" ||
    task.goal !== SMOKE_EXECUTED_CAT_GOAL ||
    (task.seedFiles?.length ?? 0) !== 0
  ) {
    throw new SandboxExecutedVerificationInconclusiveError("smoke-task-shape-unsupported");
  }
  const root = resolve(workdir);
  if (task.workdir !== undefined && resolve(task.workdir) !== root) {
    throw new SandboxExecutedVerificationInconclusiveError("smoke-workspace-root-mismatch");
  }
  // This public stdin/stdout task has no workspace inputs. Requiring a pristine root ensures task
  // tests, solutions, prior-run artifacts, and grader material cannot enter the verifier snapshot.
  if (readdirSync(root).length > 0) {
    throw new SandboxExecutedVerificationInconclusiveError("smoke-workspace-not-pristine");
  }
}

const smokeExecutedVerifierSandboxFor: NonNullable<
  CreateHarnessAgentOptions["executedVerifierSandboxFor"]
> = (task, workdir) => {
  assertSmokeExecutedVerifierTask(task, workdir);
  return new DockerSandbox({
    mode: "docker",
    root: workdir,
    image: OMEGA_HARNESS_DIRECT_VERIFIER_IMAGE,
    network: "none",
    inheritEnv: false,
    env: {}
  });
};

function unsupportedExecutedVerifierSandboxFor(benchId: string): () => never {
  return () => {
    throw new SandboxExecutedVerificationInconclusiveError(`${benchId}-verifier-shape-unsupported`);
  };
}

export function createWiredBench(benchId: string): WiredBench {
  switch (benchId) {
    case "smoke":
      return {
        adapter: createSmokeAdapter(),
        harness: releaseVerifierHarness(smokeExecutedVerifierSandboxFor)
      };
    case "coding-local":
      return {
        adapter: createCodingAdapter(),
        harness: releaseVerifierHarness(unsupportedExecutedVerifierSandboxFor("coding-local"))
      };
    case "toolcall": {
      // Per-task recording stubs flow through the extraToolsFor seam; the serial runner makes the
      // adapter's taskId-keyed stub map safe.
      const wiring = createToolcallAdapter();
      return {
        adapter: wiring.adapter,
        harness: {
          ...releaseVerifierHarness(unsupportedExecutedVerifierSandboxFor("toolcall")),
          extraToolsFor: wiring.extraToolsFor
        }
      };
    }
    case "tb2":
      // The container-exec sandbox seam: the adapter marks each task with metadata.tb2Container and
      // tb2SandboxFor swaps the agent's sandbox so the WHOLE toolkit operates inside that container.
      return {
        adapter: createTb2Adapter(),
        harness: {
          ...releaseVerifierHarness(unsupportedExecutedVerifierSandboxFor("tb2")),
          sandboxFor: tb2SandboxFor
        }
      };
    default:
      throw new Error(
        benchNotWiredMessage(benchId)
      );
  }
}

/** Back-compat convenience for callers that only need the adapter. */
export function createAdapter(benchId: string): BenchAdapter {
  return createWiredBench(benchId).adapter;
}

export { createSmokeAdapter };
