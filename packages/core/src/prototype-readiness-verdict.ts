/**
 * One verdict for the no-UI prototype handoff.
 *
 * `omega prototype readiness --check` and `omega prototype artifact-plan` read
 * the same readiness packet, but the artifact plan lifted the plan-scoped
 * `ready` ("no required producer command is blocked") to its top level. A
 * packet whose readiness was `blocked` on a missing gate therefore reported
 * `status=ready`, `ready=true` and `handoffAction=release_ready` while listing
 * that same item as a readiness blocker.
 *
 * The top-level handoff verdict must be derived from the whole blocker set:
 * the readiness packet's own verdict, the producer plan's verdict, and the
 * consistency blockers recomputed from the declared gates.
 */

export type OmegaNoUiPrototypeHandoffStatus = "ready" | "attention_required" | "blocked";

export type OmegaNoUiPrototypeHandoffAction =
  | "inspect_integrity_blockers"
  | "run_next_executable_command"
  | "resolve_command_placeholders"
  | "inspect_readiness_blockers"
  | "release_ready"
  | "no_required_action";

export interface OmegaNoUiPrototypeHandoffVerdictInput {
  /** `status` recorded on the readiness packet. */
  readonly readinessStatus?: string | undefined;
  /** `ready` recorded on the readiness packet. */
  readonly readinessReady?: boolean | undefined;
  /** `status` of `next.artifactProducerPlan`. Plan scope only. */
  readonly planStatus?: string | undefined;
  /** `ready` of `next.artifactProducerPlan`. Plan scope only. */
  readonly planReady?: boolean | undefined;
  /** Packet-integrity blockers: the packet cannot be trusted as written. */
  readonly integrityBlockers: readonly string[];
  /** Gate blockers recomputed from the packet's declared gates. */
  readonly readinessBlockers: readonly string[];
  /** Required producer commands that are open and directly executable. */
  readonly requiredExecutableOpenCommandCount: number;
  /** Required producer commands that are open but carry unresolved placeholders. */
  readonly requiredPlaceholderOpenCommandCount: number;
}

export interface OmegaNoUiPrototypeHandoffVerdict {
  readonly status: OmegaNoUiPrototypeHandoffStatus;
  readonly ready: boolean;
  /** True when no packet-integrity blocker stands: the packet can be acted on. */
  readonly readinessValid: boolean;
  readonly handoffAction: OmegaNoUiPrototypeHandoffAction;
  /** Every blocker behind this verdict, integrity first, deduplicated. */
  readonly blockers: readonly string[];
  readonly blockerCount: number;
  readonly summary: string;
}

/**
 * Derives the top-level handoff verdict from the same blocker set the
 * `--check` exits use, so `prototype readiness` and `prototype artifact-plan`
 * cannot disagree about whether a prototype may advance.
 */
export function omegaNoUiPrototypeHandoffVerdict(
  input: OmegaNoUiPrototypeHandoffVerdictInput
): OmegaNoUiPrototypeHandoffVerdict {
  const integrityBlockers = [...input.integrityBlockers];
  const readinessBlockers = [...input.readinessBlockers];
  const blockers = dedupe([...integrityBlockers, ...readinessBlockers]);
  const readinessValid = integrityBlockers.length === 0;
  const readinessReady = input.readinessReady !== false && input.readinessStatus !== "blocked";
  const planReady = input.planReady === true;
  const ready = readinessValid && readinessReady && planReady && blockers.length === 0;
  const status = handoffStatus({
    blockers,
    readinessStatus: input.readinessStatus,
    planStatus: input.planStatus,
    ready
  });
  const handoffAction = handoffActionFor({ ...input, readinessValid, readinessReady, planReady, blockers });
  return {
    status,
    ready,
    readinessValid,
    handoffAction,
    blockers,
    blockerCount: blockers.length,
    summary: handoffSummary({ status, handoffAction, blockers, planReady })
  };
}

function handoffStatus(input: {
  readonly blockers: readonly string[];
  readonly readinessStatus: string | undefined;
  readonly planStatus: string | undefined;
  readonly ready: boolean;
}): OmegaNoUiPrototypeHandoffStatus {
  if (input.blockers.length > 0 || input.readinessStatus === "blocked" || input.planStatus === "blocked") {
    return "blocked";
  }
  if (input.readinessStatus === "attention_required" || input.planStatus === "attention_required") {
    return "attention_required";
  }
  return input.ready ? "ready" : "attention_required";
}

function handoffActionFor(input: OmegaNoUiPrototypeHandoffVerdictInput & {
  readonly readinessValid: boolean;
  readonly readinessReady: boolean;
  readonly planReady: boolean;
  readonly blockers: readonly string[];
}): OmegaNoUiPrototypeHandoffAction {
  // A packet that cannot be trusted is inspected before anything is executed.
  if (!input.readinessValid) {
    return "inspect_integrity_blockers";
  }
  // Producer commands ARE the remediation, so they come before the blocker report.
  if (input.requiredExecutableOpenCommandCount > 0) {
    return "run_next_executable_command";
  }
  if (input.requiredPlaceholderOpenCommandCount > 0) {
    return "resolve_command_placeholders";
  }
  // A readiness blocker with no producer command left to run is the operator's
  // next step. This must be checked BEFORE release_ready: the plan being ready
  // says only that no producer command is blocked.
  if (input.blockers.length > 0 || !input.readinessReady) {
    return "inspect_readiness_blockers";
  }
  if (input.planReady) {
    return "release_ready";
  }
  return "no_required_action";
}

function handoffSummary(input: {
  readonly status: OmegaNoUiPrototypeHandoffStatus;
  readonly handoffAction: OmegaNoUiPrototypeHandoffAction;
  readonly blockers: readonly string[];
  readonly planReady: boolean;
}): string {
  if (input.status === "ready") {
    return "No-UI prototype readiness and its artifact producer plan agree: the prototype is release ready.";
  }
  const blocked = input.blockers.length === 1
    ? "1 blocker stands"
    : `${input.blockers.length} blockers stand`;
  const plan = input.planReady
    ? "the artifact producer plan has no blocked required command"
    : "the artifact producer plan still has required work";
  return `No-UI prototype handoff is ${input.status}: ${blocked} and ${plan}. Next: ${input.handoffAction}.`;
}

function dedupe(values: readonly string[]): string[] {
  return [...new Set(values)];
}
