// One benchmark attempt's composition — one concern: turn a `BenchSurfaceBindingInput` into the
// controller that will run it AND the record of what was assembled, in ONE act.
//
// AUDIT INVARIANT 1: a surface must
// not be assemblable without becoming measurable. `assembleSurface` enforces that structurally, so
// the migrated path here cannot return a controller without an attestation.
//
// The pre-migration assembly is RETAINED, not deleted. `benchSurfaceBindingGaps` names every fact
// this attempt has that `OmegaSurfaceBinding` cannot carry; when there is one, the attempt composes
// exactly as it did before and still emits today's record. Dropping a default-deny pre-action
// authorizer, a hash-chained syscall ledger or a durable learning store to reach a uniform assembly
// would be a security and evidence regression — audit §D: convergence means the differences are
// DECLARED, not erased.

import {
  createOmega,
  type CanonicalAgentController,
  type LearningStore,
  type RuntimeMiddleware,
  type SkillRegistry
} from "@omega/core";

import { assembleSurface } from "./assemble-surface.js";
import {
  observeBenchSurfaceComposition,
  type BenchSurfaceComposition
} from "./bench-surface-attestation.js";
import {
  BENCH_SANDBOX_RESTRICTIONS,
  benchOrganPosture,
  createBenchSurfaceBinding,
  type BenchSurfaceBindingInput
} from "./bench-surface-binding.js";
import type { GovernanceWiring } from "./governance.js";
import {
  knownSurfaceFact,
  type SurfaceBrowserOriginPolicy,
  type SurfaceParityValue
} from "./surface-parity-attestation.js";

/** A fact this attempt has, that `OmegaSurfaceBinding` has no member for. */
export interface BenchSurfaceBindingGap {
  /** The binding member (or runtime option) that would have had to carry it. */
  readonly member: string;
  readonly reason: string;
}

/**
 * The facts this attempt has that the binding cannot carry.
 *
 * Non-empty means the attempt composes the PRE-MIGRATION way. That is not a fallback for
 * convenience: dropping any of these would change what the run does (`preActionAuthorizer` is a
 * default-deny gate, `syscallTable` is the hash-chained audit ledger, `learning` is the durable
 * cross-task mind) or would put a value in the record that the harness cannot observe.
 */
export function benchSurfaceBindingGaps(input: {
  readonly governance: GovernanceWiring;
  readonly hostSuppliedSandboxFactory: boolean;
  readonly learning?: LearningStore;
  readonly skills?: SkillRegistry;
  readonly taskMiddleware?: readonly RuntimeMiddleware[];
  readonly taskOwnsSandboxLifetime?: boolean;
  readonly browserOriginPolicy: SurfaceParityValue<SurfaceBrowserOriginPolicy>;
}): readonly BenchSurfaceBindingGap[] {
  const gaps: BenchSurfaceBindingGap[] = [];
  if ((input.taskMiddleware?.length ?? 0) > 0) {
    gaps.push({
      member: "OmegaRuntimeOptions.middleware",
      reason: "task middleware is not represented by OmegaSurfaceBinding; direct assembly preserves these hooks"
    });
  }
  if (input.taskOwnsSandboxLifetime === true) {
    gaps.push({
      member: "OmegaRuntimeOptions.disposeSandboxAfterRun",
      reason: "task-owned sandbox lifetime must span the first run and task-check repair, with cleanup at task end"
    });
  }
  if (input.governance.preActionAuthorizer !== undefined) {
    gaps.push({
      member: "OmegaRuntimeOptions.preActionAuthorizer",
      reason:
        "profile governance.preActionDeny wires a default-deny pre-action authorizer " +
        "(governance.ts:81-85); OmegaSurfaceBinding has no member for it and assembleSurface would " +
        "silently drop the gate"
    });
  }
  if (input.governance.syscallTable !== undefined || input.governance.syscallPrincipal !== undefined) {
    gaps.push({
      member: "OmegaRuntimeOptions.syscallTable + syscallPrincipal",
      reason:
        "profile governance.syscallAudit wires the hash-chained syscall authorize+audit pair " +
        "(governance.ts:88-100); OmegaSurfaceBinding has no member for either, and dropping them " +
        "removes the audit ledger AND changes resolvedRuntime.policy.mode"
    });
  }
  if (input.learning !== undefined) {
    gaps.push({
      member: "OmegaRuntimeOptions.learning",
      reason:
        "profile memory.persistDir mounts the durable unified mind, whose `learning` store has no " +
        "binding member (SurfaceMemoryBinding carries `store` only)"
    });
  }
  if (input.skills !== undefined) {
    gaps.push({
      member: "OmegaRuntimeOptions.skills",
      reason:
        "host-loaded skills registry is not represented by OmegaSurfaceBinding; direct assembly mounts the loaded SkillRegistry"
    });
  }
  if (input.hostSuppliedSandboxFactory) {
    gaps.push({
      member: "SurfaceSandboxBinding.restrictions",
      reason:
        "the host injected the sandbox through CreateHarnessAgentOptions.sandboxFor, and the " +
        "harness holds only a Sandbox instance: LocalSandbox keeps its policy private " +
        "(core/src/sandbox.ts:279), so the command denylist, forbidden paths, env inheritance and " +
        "shell confinement cannot be read, and SurfaceSandboxRestrictions has no unknown state"
    });
  }
  const policy = input.browserOriginPolicy;
  if (policy.known && policy.value.kind !== "no-browser") {
    gaps.push({
      member: "SurfaceBrowserBinding.session",
      reason:
        "the host declared a browser origin policy other than no-browser, so the binding requires a " +
        "non-none browser session; the harness cannot know whose Chromium or whose cookies a " +
        "host-injected browser tool drives, and `session` has no unknown state"
    });
  }
  return gaps;
}

/**
 * How this attempt was composed.
 *
 * `path` is the migration's own observable: a test can prove the shared seam was used rather than
 * inferring it from an attestation that is identical either way by construction.
 */
export interface BenchAttemptComposition {
  readonly controller: CanonicalAgentController;
  readonly surface: BenchSurfaceComposition;
  readonly path: "surface-binding" | "unmigrated-direct-assembly";
  readonly gaps: readonly BenchSurfaceBindingGap[];
}

/**
 * Compose one benchmark attempt: through `assembleSurface` when the binding can carry every fact,
 * and the pre-migration way when it cannot.
 *
 * A binding the validator refuses also falls back rather than throwing. Refusing to run because a
 * record could not be built would change what the benchmark DOES, which is the one thing this
 * migration may not do (`bench-surface-attestation.ts`'s TOTAL discipline).
 */
export function composeBenchAttempt(input: BenchSurfaceBindingInput): BenchAttemptComposition {
  const gaps = benchSurfaceBindingGaps({
    governance: input.governance,
    hostSuppliedSandboxFactory: input.hostSuppliedSandboxFactory,
    ...(input.taskMiddleware !== undefined ? { taskMiddleware: input.taskMiddleware } : {}),
    ...(input.taskOwnsSandboxLifetime !== undefined ? { taskOwnsSandboxLifetime: input.taskOwnsSandboxLifetime } : {}),
    ...(input.learning !== undefined ? { learning: input.learning } : {}),
    ...(input.skills !== undefined ? { skills: input.skills } : {}),
    browserOriginPolicy: input.browserOriginPolicy
  });
  if (gaps.length === 0) {
    try {
      const assembled = assembleSurface(createBenchSurfaceBinding(input));
      return {
        controller: assembled.controller,
        surface: {
          surfaceParity: assembled.attestation,
          ...(assembled.executionComposition !== undefined
            ? { executionComposition: assembled.executionComposition }
            : {})
        },
        path: "surface-binding",
        gaps
      };
    } catch (error) {
      return directAssembly(input, [
        {
          member: "OmegaSurfaceBinding",
          reason: `the binding was refused for this attempt: ${errorText(error)}`
        }
      ]);
    }
  }
  return directAssembly(input, gaps);
}

/**
 * The pre-migration composition, unchanged: `createOmega` with the arguments
 * `create-harness-agent.ts` has always passed, then a separate composition observation.
 */
function directAssembly(
  input: BenchSurfaceBindingInput,
  gaps: readonly BenchSurfaceBindingGap[]
): BenchAttemptComposition {
  const middleware = [...(input.taskMiddleware ?? [])];
  const app = createOmega({
    providers: [input.provider],
    sandboxFactory: input.sandboxFactory,
    ...(input.isolatedVerifierFactory !== undefined
      ? { executedVerifierSandboxFactory: input.isolatedVerifierFactory }
      : {}),
    disposeSandboxAfterRun: input.taskOwnsSandboxLifetime !== true,
    maxTurns: input.maxTurns,
    toolConcurrency: input.profile.toolConcurrency,
    ...(middleware.length > 0 ? { middleware } : {}),
    approvalRiskThreshold: "high",
    ...input.governance,
    ...input.organs,
    // Harness-added middleware (wrap-up, write guard) runs after the task's own; it must not replace it.
    ...(input.middleware !== undefined ? { middleware: [...middleware, ...input.middleware] } : {}),
    ...(input.memoryStore !== undefined ? { memory: input.memoryStore } : {}),
    ...(input.learning !== undefined ? { learning: input.learning } : {}),
    ...(input.skills !== undefined ? { skills: input.skills } : {}),
    ...(input.trace !== undefined ? { trace: input.trace } : {}),
    agents: [{ spec: input.agentSpec, tools: [...input.tools] }],
    defaultAgent: input.agentSpec.id
  });
  return {
    controller: app.controller,
    surface: observeBenchSurfaceComposition({
      controller: app.controller,
      agentSpec: input.agentSpec,
      mountedToolNames: input.agentSpec.tools ?? [],
      executionId: input.executionId,
      profile: input.profile,
      executedVerification: input.executedVerification,
      effectiveMaxTurns: input.maxTurns,
      modelRoute: input.modelRoute,
      memoryContext: input.memoryContext,
      societyDeclaration: input.societyDeclaration,
      sandboxIdentity: input.sandboxIdentity,
      browserOriginPolicy: input.browserOriginPolicy,
      // The SAME two declarations the binding path makes, from the same helpers, so the unmigrated
      // fallback cannot report a different sandbox posture or a different organ posture than the
      // migrated one for an identical attempt.
      sandboxRestrictions: knownSurfaceFact(BENCH_SANDBOX_RESTRICTIONS),
      organPosture: knownSurfaceFact(
        benchOrganPosture(input.organs, input.env).posture
      ),
      ...(input.declaredDivergences !== undefined
        ? { declaredDivergences: input.declaredDivergences }
        : {})
    }),
    path: "unmigrated-direct-assembly",
    gaps
  };
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const normalized = text.replace(/\s+/gu, " ").trim();
  return normalized.length === 0 ? "no failure detail was reported" : normalized;
}
