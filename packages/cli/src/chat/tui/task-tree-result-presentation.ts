import { safeTuiDetailText } from "./error-safety.js";

const PROTOCOLS: Readonly<Record<string, string>> = {
  run_task_tree: "omega-chat-task-tree-run/v0",
  drive_task_tree: "omega-chat-task-tree-drive/v0",
  advance_task_tree: "omega-chat-task-advance/v0",
  run_task_tree_direct: "omega-chat-task-direct/v0",
  run_task_tree_elastic: "omega-chat-task-elastic/v0",
  run_task_tree_society: "omega-chat-task-society/v0",
};
type Receipt = Record<string, unknown>;

function object(value: unknown): Receipt | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Receipt : undefined;
}

function nativeReceipt(value: unknown): Receipt | undefined {
  const receipt = object(value);
  return receipt !== undefined && Object.values(PROTOCOLS).includes(String(receipt.protocol)) ? receipt : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/** Follow only the current execution receipt, never planning/dependency evidence or provider text. */
function executionTrail(root: Receipt): Receipt[] {
  const trail = [root];
  for (let depth = 0; depth < 4; depth += 1) {
    const current = trail[trail.length - 1]!;
    let child: Receipt | undefined;
    if (current.protocol === PROTOCOLS.run_task_tree) {
      const drive = nativeReceipt(current.drive);
      if (drive?.protocol === PROTOCOLS.drive_task_tree) child = drive;
    } else if (current.protocol === PROTOCOLS.drive_task_tree && current.stopReason === "step_failed") {
      if (Array.isArray(current.steps)) {
        for (let i = current.steps.length - 1; i >= 0; i -= 1) {
          const result = nativeReceipt(object(current.steps[i])?.result);
          if (result !== undefined && result.protocol === PROTOCOLS.advance_task_tree && result.ok === false) {
            child = result;
            break;
          }
        }
      }
    } else if (current.protocol === PROTOCOLS.advance_task_tree) {
      const result = nativeReceipt(current.result);
      if (result !== undefined && [PROTOCOLS.run_task_tree_direct, PROTOCOLS.run_task_tree_elastic, PROTOCOLS.run_task_tree_society].includes(String(result.protocol))) child = result;
    }
    if (child === undefined) break;
    trail.push(child);
  }
  return trail;
}

function failureCause(trail: readonly Receipt[]): string | undefined {
  for (const receipt of [...trail].reverse()) {
    if (receipt.ok !== false) continue;
    const cause = text(receipt.reason) ?? text(object(receipt.nodeArtifact)?.reason)
      ?? text(object(receipt.directResult)?.reason) ?? text(receipt.stopReason);
    if (cause !== undefined) return cause;
  }
  return undefined;
}

function hasItems(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

function outcome(root: Receipt, trail: readonly Receipt[], runtimeOk: boolean): string {
  if (!runtimeOk) return "task-tree tool failed";
  if (trail.some((receipt) => receipt.ok === false)) {
    const leaf = trail[trail.length - 1]!;
    if (leaf.reason === "tool_budget_exhausted" && leaf.executes === false
      && trail.every((receipt) => receipt.executes !== true)) return "deferred · no execution";
    return "task-tree step failed";
  }
  if (root.ok !== true) return "task tree incomplete";
  const drive = trail.find((receipt) => receipt.protocol === PROTOCOLS.drive_task_tree);
  const stop = text(drive?.stopReason) ?? text(root.stopReason)?.replace(/^drive_/, "");
  const status = object(drive?.finalStatus);
  const mergePending = stop === "merge_pending" || hasItems(status?.mergePending)
    || (typeof status?.pendingMerge === "number" && status.pendingMerge > 0);
  if (mergePending) return "merge review pending";
  if (stop === "complete" && drive?.complete === true && status?.complete !== false
    && ![status?.running, status?.blocked, status?.waiting].some(hasItems)) return "task-tree evidence complete";
  if (stop === "single_path") return "direct path selected";
  if (stop === "dispatch_background_started" || stop === "background_started") return "background work started";
  if (stop === "waiting_or_running") return "waiting for task-tree work";
  if (stop === "blocked") return "task tree blocked";
  if (stop === "step_limit") return "task tree incomplete · step limit";
  if (stop === "idle") return "no task-tree step ran";
  if (root.protocol === PROTOCOLS.advance_task_tree) {
    if (root.phase === "background" && root.executes === true) return "background work started";
    if (root.phase === "idle" || root.executes === false) return "no task-tree step ran";
    if (trail.length > 1 && root.executes === true) return "node result recorded";
  }
  if ([PROTOCOLS.run_task_tree_direct, PROTOCOLS.run_task_tree_elastic, PROTOCOLS.run_task_tree_society].includes(String(root.protocol))
    && root.executes === true) return "node result recorded";
  return "task tree incomplete";
}

/** Presentation only. Native receipt and runtime success remain separate; neither proves merge. */
export function taskTreeResultPresentation(name: string, content: unknown, runtimeOk = true): {
  readonly summary: string;
  readonly detail: string;
} | undefined {
  const normalized = name.toLowerCase().split(/__|:/).pop() ?? name;
  const protocol = PROTOCOLS[normalized];
  if (protocol === undefined) return undefined;
  let value = content;
  if (typeof value === "string") {
    try { value = JSON.parse(value) as unknown; } catch { return undefined; }
  }
  const root = object(value);
  if (root?.protocol !== protocol) return undefined;
  const trail = executionTrail(root);
  const label = outcome(root, trail, runtimeOk);
  const cause = failureCause(trail);
  const summary = safeTuiDetailText(cause !== undefined && label.includes("failed") ? `${label} · ${cause}` : label, 100);
  const leaf = trail[trail.length - 1]!;
  const nodeId = text(object(leaf.node)?.id);
  const stopReason = text(root.stopReason) ?? text(trail.find((receipt) => receipt.protocol === PROTOCOLS.drive_task_tree)?.stopReason);
  const detail = [
    label,
    ...(cause !== undefined ? [`Cause: ${safeTuiDetailText(cause)}`] : []),
    ...(nodeId !== undefined ? [`Node: ${safeTuiDetailText(nodeId, 80)}`] : []),
    ...(stopReason !== undefined && stopReason !== cause ? [`Stop: ${safeTuiDetailText(stopReason, 100)}`] : []),
  ].join("\n");
  return { summary, detail };
}
