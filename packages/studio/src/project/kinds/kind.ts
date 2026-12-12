// The interface every entry kind implements.

import type { StudioEntryLoadError } from "@omega/studio-protocol";
import type { StudioEntryBody } from "../types.js";

export interface StudioEntryKindContext {
  /** The whole module the export came from, for companion exports such as `app`, `agents` or `runtime`. */
  readonly module: Readonly<Record<string, unknown>>;
  /** Where the export came from, for messages (`./entries/router.ts#workflow`). */
  readonly where: string;
  /** Project root directory for resolving relative spec paths such as `sandbox.root`. */
  readonly baseDir?: string;
}

export interface StudioEntryKind {
  readonly kind: string;
  /** Whether a value has this kind's shape. */
  matches(value: unknown): boolean;
  /** Builds the entry body; throws StudioEntryLoadFailure for a named load error. */
  load(value: unknown, context: StudioEntryKindContext): StudioEntryBody;
}

/** A load error an entry kind or the loader reports by name. */
export class StudioEntryLoadFailure extends Error {
  readonly loadError: StudioEntryLoadError;

  constructor(code: StudioEntryLoadError["code"], message: string, hint: string | null = null) {
    super(message);
    this.name = "StudioEntryLoadFailure";
    this.loadError = { code, message, hint };
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A workflow graph: id, name, nodes and edges. */
export function isWorkflowGraph(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return typeof value.id === "string" && value.id.trim() !== "" && typeof value.name === "string" && value.name.trim() !== "" &&
    Array.isArray(value.nodes) && Array.isArray(value.edges);
}

/** A defineWorkflow() result: the graph plus the agent and tool objects it carries. */
export function isOmegaWorkflow(value: unknown): boolean {
  return isRecord(value) && isWorkflowGraph(value.workflow) && Array.isArray(value.agents) && Array.isArray(value.tools);
}
