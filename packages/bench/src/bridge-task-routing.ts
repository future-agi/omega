export const TERMINAL_BENCH_BRIDGE_TASK_ROUTING_PROTOCOL =
  "omega-terminal-bench-bridge-task-routing/v0" as const;

export type TerminalBenchBridgeTaskRoute = "direct" | "society" | "verified-tree";

export interface TerminalBenchBridgeTaskRoutingDecision {
  readonly protocol: typeof TERMINAL_BENCH_BRIDGE_TASK_ROUTING_PROTOCOL;
  readonly route: TerminalBenchBridgeTaskRoute;
  readonly reason: "atomic-task" | "decomposable-task" | "complex-decomposable-task";
  readonly signals: readonly string[];
}

export interface ResolveTerminalBenchBridgeTaskRouteInput {
  readonly decision: TerminalBenchBridgeTaskRoutingDecision;
  readonly verifiedTree?: string | undefined;
  readonly society?: string | undefined;
}

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_VALUES = new Set(["0", "false", "no", "off"]);

/**
 * Selects orchestration from task topology, not apparent domain difficulty.
 * A hard implementation with one deliverable still belongs on the direct executable path.
 */
export function selectTerminalBenchBridgeTaskRoute(
  instruction: string
): TerminalBenchBridgeTaskRoutingDecision {
  const text = instruction.toLowerCase().replace(/\s+/g, " ").trim();
  const atomicSignals = matchingSignals(text, [
    ["code-golf", /\bcode[\s-]?golf\b/],
    ["single-file", /\b(?:single|one)\s+(?:source\s+)?file\b/],
    ["size-constrained-source", /\b(?:fit|keep|limit|under|within)\b.{0,48}\b(?:bytes?|characters?|lines?)\b/],
    ["one-deliverable", /\b(?:only|single|one)\s+(?:required\s+)?deliverable\b/]
  ]);
  const topologySignals = matchingSignals(text, [
    ["multiple-repositories", /\b(?:multiple|several|two|three)\s+(?:git\s+)?repositor(?:y|ies)\b|\bacross\s+(?:the\s+)?[^.]{0,80}\brepositor(?:y|ies)\b/],
    ["multiple-services", /\b(?:multiple|several|two|three)\s+(?:independent\s+)?services?\b|\bmicroservices?\b/],
    ["independent-deliverables", /\b(?:multiple|several|two|three)\s+(?:independent\s+)?deliverables?\b|\bindependently\s+(?:testable|deployable)\b/],
    ["frontend-backend", /\b(?:front[ -]?end|web client)\b.{0,160}\b(?:back[ -]?end|api server)\b|\b(?:back[ -]?end|api server)\b.{0,160}\b(?:front[ -]?end|web client)\b/],
    ["client-server", /\bclient\b.{0,120}\bserver\b|\bserver\b.{0,120}\bclient\b/],
    ["database-api-worker", /\b(?:database|schema|migration)\b.{0,200}\b(?:api|endpoint)\b.{0,200}\b(?:worker|queue|consumer)\b|\b(?:worker|queue|consumer)\b.{0,200}\b(?:api|endpoint)\b.{0,200}\b(?:database|schema|migration)\b/],
    ["multi-package", /\b(?:multiple|several|two|three)\s+(?:independent\s+)?(?:packages|modules|components)\b/]
  ]);

  const strongTopology = topologySignals.some((signal) =>
    signal === "multiple-repositories"
    || signal === "multiple-services"
    || signal === "independent-deliverables"
  );

  if (topologySignals.length >= 2) {
    return decision("verified-tree", "complex-decomposable-task", topologySignals);
  }
  if (topologySignals.length === 1 && (atomicSignals.length === 0 || strongTopology)) {
    return decision("society", "decomposable-task", topologySignals);
  }
  return decision("direct", "atomic-task", atomicSignals.length > 0 ? atomicSignals : ["no-independent-topology"]);
}

/** Resolves explicit operator controls before falling back to task-aware routing. */
export function resolveTerminalBenchBridgeTaskRoute(
  input: ResolveTerminalBenchBridgeTaskRouteInput
): TerminalBenchBridgeTaskRoute {
  const verifiedTree = explicitBoolean(input.verifiedTree);
  const society = explicitBoolean(input.society);
  if (verifiedTree === true) {
    return "verified-tree";
  }
  if (verifiedTree === false) {
    return society === true ? "society" : "direct";
  }
  if (society === true) {
    return "society";
  }
  if (society === false) {
    return "direct";
  }
  return input.decision.route;
}

function matchingSignals(
  text: string,
  patterns: ReadonlyArray<readonly [string, RegExp]>
): string[] {
  return patterns.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);
}

function explicitBoolean(value: string | undefined): boolean | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  if (TRUE_VALUES.has(normalized)) {
    return true;
  }
  if (FALSE_VALUES.has(normalized)) {
    return false;
  }
  return undefined;
}

function decision(
  route: TerminalBenchBridgeTaskRoute,
  reason: TerminalBenchBridgeTaskRoutingDecision["reason"],
  signals: readonly string[]
): TerminalBenchBridgeTaskRoutingDecision {
  return {
    protocol: TERMINAL_BENCH_BRIDGE_TASK_ROUTING_PROTOCOL,
    route,
    reason,
    signals: [...signals]
  };
}
