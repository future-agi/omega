/**
 * One resolver, and one option table, for the workflow run store.
 *
 * `workflow run`, `approve`, `resume`, `list`, `approvals`, `get` and
 * `evidence` all have to agree on where durable workflow runs live. When the
 * writer defaulted to "nowhere" and the readers defaulted to
 * `.omega/workflow-runs.json`, a failed run printed a full receipt to stdout
 * and then vanished from history (OMEGA-QA-018).
 *
 * The help text is rendered from the same table the parser reads, so a flag
 * cannot be honoured by the handler and missing from `--help` (WA-CLI2-002).
 */

export const DEFAULT_WORKFLOW_RUN_STORE_PATH = ".omega/workflow-runs.json";
export const DEFAULT_WORKFLOW_RUN_STORE_SQLITE_PATH = ".omega/workflow-runs.sqlite";

export type WorkflowRunStoreOptionKind = "value" | "opt_out";

export interface WorkflowRunStoreOption {
  readonly flag: string;
  readonly kind: WorkflowRunStoreOptionKind;
  /** Placeholder shown in usage, e.g. `.omega/workflow-runs.json`. */
  readonly argument?: string;
  readonly description: string;
  /** Aliases accepted by the parser but not shown in usage. */
  readonly aliases?: readonly string[];
  /** Whether this flag appears in the one-line usage string. */
  readonly usage: boolean;
}

/**
 * The flags the run-store parser honours. Both the parser below and the help
 * renderer read this table, so they cannot drift apart.
 */
export const WORKFLOW_RUN_STORE_OPTIONS: readonly WorkflowRunStoreOption[] = [
  {
    flag: "--run-store",
    kind: "value",
    argument: `${DEFAULT_WORKFLOW_RUN_STORE_PATH}|${DEFAULT_WORKFLOW_RUN_STORE_SQLITE_PATH}`,
    description: `Durable run store to read and write. Defaults to ${DEFAULT_WORKFLOW_RUN_STORE_PATH}.`,
    usage: true
  },
  {
    flag: "--no-run-store",
    kind: "opt_out",
    description: "Run without persisting: the run is not discoverable through workflow list, get or approvals.",
    aliases: ["--no-store", "--ephemeral"],
    usage: true
  }
];

/** One-line usage fragment, e.g. `[--run-store …] [--no-run-store]`. */
export function workflowRunStoreUsageFragment(): string {
  return WORKFLOW_RUN_STORE_OPTIONS
    .filter((option) => option.usage)
    .map((option) => (option.argument === undefined ? `[${option.flag}]` : `[${option.flag} ${option.argument}]`))
    .join(" ");
}

/** Indented help lines describing each run-store flag. */
export function workflowRunStoreHelpLines(indent = "    "): string[] {
  return WORKFLOW_RUN_STORE_OPTIONS.map((option) => {
    const aliases = option.aliases === undefined ? "" : ` (also ${option.aliases.join(", ")})`;
    return `${indent}${option.flag}${aliases}: ${option.description}`;
  });
}

/**
 * The store readers use. Always a path: history commands have nothing to read
 * from otherwise.
 */
export function workflowRunStorePath(args: readonly string[]): string {
  return explicitWorkflowRunStorePath(args) ?? DEFAULT_WORKFLOW_RUN_STORE_PATH;
}

/**
 * The store writers use. Same default as {@link workflowRunStorePath} so every
 * run - succeeded, waiting or failed - is discoverable through
 * `omega workflow list`, unless the caller explicitly opted out.
 */
export function workflowRunStoreWritePath(args: readonly string[]): string | undefined {
  if (hasWorkflowRunStoreOptOut(args)) {
    return undefined;
  }
  return workflowRunStorePath(args);
}

/** True when the caller asked for a run that is not persisted. */
export function hasWorkflowRunStoreOptOut(args: readonly string[]): boolean {
  return optionFlags("opt_out").some((flag) => args.includes(flag));
}

function explicitWorkflowRunStorePath(args: readonly string[]): string | undefined {
  for (const flag of optionFlags("value")) {
    const index = args.indexOf(flag);
    const value = index >= 0 ? args[index + 1] : undefined;
    if (value !== undefined && !value.startsWith("--")) {
      return value;
    }
  }
  return undefined;
}

function optionFlags(kind: WorkflowRunStoreOptionKind): string[] {
  return WORKFLOW_RUN_STORE_OPTIONS
    .filter((option) => option.kind === kind)
    .flatMap((option) => [option.flag, ...(option.aliases ?? [])]);
}
