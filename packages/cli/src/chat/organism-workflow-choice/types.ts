export const ORGANISM_WORKFLOW_CHOICE_PROTOCOL = "omega-chat-organism-workflow-choice/v0" as const;

export type OrganismWorkflowSignalId =
  | "structured_multi_focus"
  | "evidence_backed_synthesis"
  | "multi_component"
  | "research_plus_coding"
  | "verification_review"
  | "dependent_phases"
  | "parallel_background"
  | "parallel_roadmap_benchmark_workstreams"
  | "distributed_team_workflow"
  | "roadmap_handoff_acceptance"
  | "handoff_documentation"
  | "organ_integration"
  | "onboarding_setup_flow"
  | "external_coding_bridge"
  | "recursive_self_improvement"
  | "minimum_organism_blueprint"
  | "terminal_chat_layer_inventory"
  | "feature_inventory"
  | "frontier_chat_os"
  | "long_running_safety";

export interface OrganismWorkflowSignalDefinition {
  readonly id: OrganismWorkflowSignalId;
  readonly label: string;
  readonly matches: (text: string) => boolean;
}

export interface OrganismWorkflowSignal {
  readonly id: OrganismWorkflowSignalId;
  readonly label: string;
}

export type OrganismWorkflowRoute = "direct" | "organism";

export interface OrganismWorkflowChoice {
  readonly protocol: typeof ORGANISM_WORKFLOW_CHOICE_PROTOCOL;
  readonly route: OrganismWorkflowRoute;
  readonly signalCount: number;
  readonly signals: readonly OrganismWorkflowSignal[];
  readonly explicitOrganismRequest: boolean;
  /** Which orchestration the user named when `explicitOrganismRequest` is true. */
  readonly explicitRequestKind?: "task_tree" | "team";
  readonly threshold: number;
  /**
   * What the complexity signals alone would decide. Differs from `route` when the signals meet the
   * threshold but signal auto-routing is off (the default), so receipts can still show it.
   */
  readonly signalRoute?: OrganismWorkflowRoute;
  readonly suggestedTool?: "run_task_tree";
  readonly reason: string;
}
