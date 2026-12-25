import { workflowOrganismPreflightAuditFromSnapshot } from "./workflow-organism-preflight-audit.js";

export interface TaskTreeEvidenceInput {
  readonly environmentSnapshot?: string;
}

export interface NodeEvidenceAdditions {
  readonly present: boolean;
  readonly objectiveAdditions: readonly string[];
  readonly successCriteria: readonly string[];
  readonly expectedEvidence: readonly string[];
  readonly reasons: readonly string[];
}

interface LatestWorkflowOrganismEvidence {
  readonly present: boolean;
  readonly summary: string;
  readonly routeGap: boolean;
}

export type CapabilityMapEvidenceAdditions = NodeEvidenceAdditions;
export type ComponentWorkstreamEvidenceAdditions = NodeEvidenceAdditions;
export type DistributionWorkstreamEvidenceAdditions = NodeEvidenceAdditions;
export type FinalSynthesisEvidenceAdditions = NodeEvidenceAdditions;
export type InspectionEvidenceAdditions = NodeEvidenceAdditions;
export type MemoryWorkstreamEvidenceAdditions = NodeEvidenceAdditions;
export type ReviewEvidenceAdditions = NodeEvidenceAdditions;
export type RuntimeOrganEvidenceAdditions = NodeEvidenceAdditions;

export function inspectionEvidenceAdditions(input: TaskTreeEvidenceInput): InspectionEvidenceAdditions {
  const workspaceEvidence = environmentSnapshotEvidence(input, /workspace evidence/iu);
  const toolDiscoveryEvidence = environmentSnapshotEvidence(input, /tool discovery and mcp\/platform/iu);
  const browserDriverEvidence = environmentSnapshotEvidence(input, /browser driver/iu);
  const componentAuditEvidence = environmentSnapshotEvidence(input, /component\/release audit/iu);
  const schedulingSafetyEvidence = environmentSnapshotEvidence(input, /scheduling and safety/iu);
  const objectiveAdditions = [
    ...(workspaceEvidence.present
      ? [` Include workspace evidence from the environment snapshot: ${workspaceEvidence.summary}.`]
      : []),
    ...(toolDiscoveryEvidence.present
      ? [` Include tool-discovery/MCP evidence from the environment snapshot: ${toolDiscoveryEvidence.summary}.`]
      : []),
    ...(browserDriverEvidence.present
      ? [` Include browser-driver evidence from the environment snapshot: ${browserDriverEvidence.summary}.`]
      : []),
    ...(componentAuditEvidence.present
      ? [` Include component/release-audit evidence from the environment snapshot: ${componentAuditEvidence.summary}.`]
      : []),
    ...(schedulingSafetyEvidence.present
      ? [` Include scheduling/safety evidence from the environment snapshot: ${schedulingSafetyEvidence.summary}.`]
      : []),
  ];
  const successCriteria = [
    ...(workspaceEvidence.present
      ? ["Visible workspace inspection tools are assigned before editing or claiming local proof."]
      : []),
    ...(toolDiscoveryEvidence.present
      ? ["Visible tool-discovery and MCP/platform tools are assigned before connected-tool capability claims."]
      : []),
    ...(browserDriverEvidence.present
      ? ["Visible browser-driver tools are assigned or explicitly ruled out before browser/UI claims."]
      : []),
    ...(componentAuditEvidence.present
      ? ["Visible component/release audit tools are assigned before full-stack chat integration claims."]
      : []),
    ...(schedulingSafetyEvidence.present
      ? ["Visible scheduling and safety tools are assigned before autonomous continuation or readiness claims."]
      : []),
  ];
  const expectedEvidence = [
    ...(workspaceEvidence.present
      ? ["workspace evidence map with file/search/command proof tools and local inspection notes"]
      : []),
    ...(toolDiscoveryEvidence.present
      ? ["tool-discovery/MCP platform map with visible tool names and connected-surface notes"]
      : []),
    ...(browserDriverEvidence.present
      ? ["browser-driver evidence map with visible browser tools and browser/no-browser decision"]
      : []),
    ...(componentAuditEvidence.present
      ? ["component/release audit evidence with component_status or explicit unavailable rationale"]
      : []),
    ...(schedulingSafetyEvidence.present
      ? ["scheduling/safety evidence with continuation, approval, sandbox, or safety-status notes"]
      : []),
  ];
  const reasons = [
    ...(workspaceEvidence.present ? ["workspace evidence"] : []),
    ...(toolDiscoveryEvidence.present ? ["tool-discovery evidence"] : []),
    ...(browserDriverEvidence.present ? ["browser-driver evidence"] : []),
    ...(componentAuditEvidence.present ? ["component audit evidence"] : []),
    ...(schedulingSafetyEvidence.present ? ["scheduling/safety evidence"] : []),
  ];
  return evidenceAdditions(objectiveAdditions, successCriteria, expectedEvidence, reasons);
}

export function finalSynthesisEvidenceAdditions(input: TaskTreeEvidenceInput): FinalSynthesisEvidenceAdditions {
  const audit = preflightAuditFinding(input);
  const workflowEvidence = latestWorkflowOrganismEvidence(input);
  const connectorTools = connectorToolEvidence(input);
  const taskTreeOrchestration = environmentSnapshotEvidence(input, /task-tree orchestration/iu);
  const backgroundLanes = environmentSnapshotEvidence(input, /background lanes/iu);
  const societyDirectSynthesis = environmentSnapshotEvidence(input, /society\/direct synthesis/iu);
  const memoryEvidence = environmentSnapshotEvidence(input, /^-\s*memory:/iu);
  const frameworkTools = environmentSnapshotEvidence(input, /framework\/tool-forge organs/iu);
  const realtimeTools = environmentSnapshotEvidence(input, /realtime\/session continuity/iu);
  const componentAuditEvidence = environmentSnapshotEvidence(input, /component\/release audit/iu);
  const schedulingSafetyEvidence = environmentSnapshotEvidence(input, /scheduling and safety/iu);
  const workspaceEvidence = environmentSnapshotEvidence(input, /workspace evidence/iu);
  const toolDiscoveryEvidence = environmentSnapshotEvidence(input, /tool discovery and mcp\/platform/iu);
  const browserDriverEvidence = environmentSnapshotEvidence(input, /browser driver/iu);
  const objectiveAdditions = [
    ...(workflowEvidence.present
      ? [` Carry latest workflow organism evidence into final synthesis: ${workflowEvidence.summary}.`]
      : []),
    ...(workflowEvidence.routeGap
      ? [` Carry latest workflow route-capability gap into final synthesis: ${workflowEvidence.summary}.`]
      : []),
    ...(audit.incomplete
      ? [` Carry organism_status preflight constraints into final synthesis: ${audit.details.join("; ")}.`]
      : []),
    ...(connectorTools.present
      ? [` Carry connector app-tool evidence into final synthesis: ${connectorTools.summary}.`]
      : []),
    ...(taskTreeOrchestration.present
      ? [` Carry task-tree orchestration evidence into final synthesis: ${taskTreeOrchestration.summary}.`]
      : []),
    ...(backgroundLanes.present
      ? [` Carry background-lane distribution evidence into final synthesis: ${backgroundLanes.summary}.`]
      : []),
    ...(societyDirectSynthesis.present
      ? [` Carry society/direct synthesis evidence into final synthesis: ${societyDirectSynthesis.summary}.`]
      : []),
    ...(memoryEvidence.present
      ? [` Carry memory evidence into final synthesis: ${memoryEvidence.summary}.`]
      : []),
    ...(frameworkTools.present
      ? [` Carry framework/tool-forge evidence into final synthesis: ${frameworkTools.summary}.`]
      : []),
    ...(realtimeTools.present
      ? [` Carry realtime/session-continuity evidence into final synthesis: ${realtimeTools.summary}.`]
      : []),
    ...(componentAuditEvidence.present
      ? [` Carry component/release-audit evidence into final synthesis: ${componentAuditEvidence.summary}.`]
      : []),
    ...(schedulingSafetyEvidence.present
      ? [` Carry scheduling/safety evidence into final synthesis: ${schedulingSafetyEvidence.summary}.`]
      : []),
    ...(workspaceEvidence.present
      ? [` Carry workspace evidence into final synthesis: ${workspaceEvidence.summary}.`]
      : []),
    ...(toolDiscoveryEvidence.present
      ? [` Carry tool-discovery/MCP evidence into final synthesis: ${toolDiscoveryEvidence.summary}.`]
      : []),
    ...(browserDriverEvidence.present
      ? [` Carry browser-driver evidence into final synthesis: ${browserDriverEvidence.summary}.`]
      : []),
  ];
  const successCriteria = [
    ...(workflowEvidence.present
      ? ["Final synthesis reuses latest workflow organism evidence before making readiness or completion claims."]
      : []),
    ...(workflowEvidence.routeGap
      ? ["Final synthesis names the route-capability gap before claiming full Omega organism execution."]
      : []),
    ...(audit.incomplete
      ? ["Final synthesis names unresolved preflight constraints instead of claiming full readiness."]
      : []),
    ...(connectorTools.present
      ? ["Final synthesis preserves connector app-tool evidence when connector-dependent work is discussed."]
      : []),
    ...(taskTreeOrchestration.present
      ? ["Final synthesis names task-tree planning, receipt, and drive evidence before claiming task distribution."]
      : []),
    ...(backgroundLanes.present
      ? ["Final synthesis names background-lane evidence before claiming isolated team execution."]
      : []),
    ...(societyDirectSynthesis.present
      ? ["Final synthesis names society/direct synthesis evidence before claiming elastic, delegated, or direct integration."]
      : []),
    ...(memoryEvidence.present
      ? ["Final synthesis names memory recall, write, forget, and durable-context evidence before claiming memory behavior."]
      : []),
    ...(frameworkTools.present
      ? ["Final synthesis names framework/tool-forge evidence before claiming runtime or tool adaptation."]
      : []),
    ...(realtimeTools.present
      ? ["Final synthesis names realtime/session-continuity evidence before claiming live-session readiness."]
      : []),
    ...(componentAuditEvidence.present
      ? ["Final synthesis names component/release-audit evidence before claiming full-stack chat integration."]
      : []),
    ...(schedulingSafetyEvidence.present
      ? ["Final synthesis names scheduling/safety evidence before claiming autonomous continuation or safety readiness."]
      : []),
    ...(workspaceEvidence.present
      ? ["Final synthesis names workspace inspection evidence before claiming local edits, command results, or file proof."]
      : []),
    ...(toolDiscoveryEvidence.present
      ? ["Final synthesis names tool-discovery/MCP evidence before claiming connected platform or tool availability."]
      : []),
    ...(browserDriverEvidence.present
      ? ["Final synthesis names browser-driver evidence before claiming browser or UI inspection capability."]
      : []),
  ];
  const expectedEvidence = [
    ...(workflowEvidence.present
      ? ["final response organism-evidence summary with full/partial readiness boundary"]
      : []),
    ...(workflowEvidence.routeGap
      ? ["final response route-capability gap summary with missing execution route boundary"]
      : []),
    ...(audit.incomplete
      ? ["final response preflight constraint summary with missing readiness facts"]
      : []),
    ...(connectorTools.present
      ? ["final response connector app-tool evidence summary with canonical connector ids"]
      : []),
    ...(taskTreeOrchestration.present
      ? ["final response task-tree orchestration summary with planning, receipt, and drive tool boundary"]
      : []),
    ...(backgroundLanes.present
      ? ["final response background-lane distribution summary with researcher/coder execution boundary"]
      : []),
    ...(societyDirectSynthesis.present
      ? ["final response society/direct synthesis summary with elastic, delegated, or direct handoff boundary"]
      : []),
    ...(memoryEvidence.present
      ? ["final response memory evidence summary with recall/write/forget and durable-context boundary"]
      : []),
    ...(frameworkTools.present
      ? ["final response framework/tool-forge summary with visible tool adaptation boundary"]
      : []),
    ...(realtimeTools.present
      ? ["final response realtime/session-continuity summary with live-session readiness boundary"]
      : []),
    ...(componentAuditEvidence.present
      ? ["final response component/release-audit summary with component_status or explicit gap"]
      : []),
    ...(schedulingSafetyEvidence.present
      ? ["final response scheduling/safety summary with approval, sandbox, continuation, or safety-status boundary"]
      : []),
    ...(workspaceEvidence.present
      ? ["final response workspace evidence summary with local file/search/command proof boundary"]
      : []),
    ...(toolDiscoveryEvidence.present
      ? ["final response tool-discovery/MCP summary with visible connected-tool boundary"]
      : []),
    ...(browserDriverEvidence.present
      ? ["final response browser-driver summary with browser/no-browser decision boundary"]
      : []),
  ];
  const reasons = [
    ...(workflowEvidence.present ? ["final organism evidence"] : []),
    ...(workflowEvidence.routeGap ? ["final route-capability gap"] : []),
    ...(audit.incomplete ? ["final preflight constraints"] : []),
    ...(connectorTools.present ? ["final connector evidence"] : []),
    ...(taskTreeOrchestration.present ? ["final task-tree orchestration evidence"] : []),
    ...(backgroundLanes.present ? ["final background-lane evidence"] : []),
    ...(societyDirectSynthesis.present ? ["final society/direct evidence"] : []),
    ...(memoryEvidence.present ? ["final memory evidence"] : []),
    ...(frameworkTools.present ? ["final framework/tool-forge evidence"] : []),
    ...(realtimeTools.present ? ["final realtime/session-continuity evidence"] : []),
    ...(componentAuditEvidence.present ? ["final component evidence"] : []),
    ...(schedulingSafetyEvidence.present ? ["final scheduling/safety evidence"] : []),
    ...(workspaceEvidence.present ? ["final workspace evidence"] : []),
    ...(toolDiscoveryEvidence.present ? ["final tool-discovery evidence"] : []),
    ...(browserDriverEvidence.present ? ["final browser-driver evidence"] : []),
  ];
  return evidenceAdditions(objectiveAdditions, successCriteria, expectedEvidence, reasons);
}

export function reviewEvidenceAdditions(input: TaskTreeEvidenceInput): ReviewEvidenceAdditions {
  const audit = preflightAuditFinding(input);
  const workflowEvidence = latestWorkflowOrganismEvidence(input);
  const connectorTools = connectorToolEvidence(input);
  const schedulingSafetyEvidence = environmentSnapshotEvidence(input, /scheduling and safety/iu);
  const componentAuditEvidence = environmentSnapshotEvidence(input, /component\/release audit/iu);
  const objectiveAdditions = [
    ...(workflowEvidence.present
      ? [` Check latest workflow organism evidence before approving completion claims: ${workflowEvidence.summary}.`]
      : []),
    ...(workflowEvidence.routeGap
      ? [` Check latest workflow route-capability gap before approving full execution claims: ${workflowEvidence.summary}.`]
      : []),
    ...(audit.incomplete
      ? [` Check organism_status preflight constraints before approving readiness: ${audit.details.join("; ")}.`]
      : []),
    ...(connectorTools.present
      ? [` Check connector app-tool evidence before approving connector-dependent claims: ${connectorTools.summary}.`]
      : []),
    ...(schedulingSafetyEvidence.present
      ? [` Check scheduling/safety evidence before approving autonomous continuation claims: ${schedulingSafetyEvidence.summary}.`]
      : []),
    ...(componentAuditEvidence.present
      ? [` Check component/release audit evidence before approving full-stack chat claims: ${componentAuditEvidence.summary}.`]
      : []),
  ];
  const successCriteria = [
    ...(workflowEvidence.present
      ? ["Review compares completion claims against latest workflow organism evidence."]
      : []),
    ...(workflowEvidence.routeGap
      ? ["Review blocks full Omega organism execution claims while route capability remains partial or missing."]
      : []),
    ...(audit.incomplete
      ? ["Review blocks full-readiness claims while preflight constraints remain unresolved."]
      : []),
    ...(connectorTools.present
      ? ["Review preserves connector app-tool evidence for connector-dependent claims."]
      : []),
    ...(schedulingSafetyEvidence.present
      ? ["Review confirms scheduling, approval, sandbox, and safety evidence before autonomous continuation claims."]
      : []),
    ...(componentAuditEvidence.present
      ? ["Review checks component/release audit evidence before full-stack chat integration claims."]
      : []),
  ];
  const expectedEvidence = [
    ...(workflowEvidence.present
      ? ["review organism-evidence comparison with done/running/blocked/readiness boundary"]
      : []),
    ...(workflowEvidence.routeGap
      ? ["review route-capability gap finding with background/direct/society execution boundary"]
      : []),
    ...(audit.incomplete
      ? ["review preflight-constraint finding with missing readiness facts"]
      : []),
    ...(connectorTools.present
      ? ["review connector app-tool evidence finding with canonical connector ids"]
      : []),
    ...(schedulingSafetyEvidence.present
      ? ["review scheduling/safety finding with approval, sandbox, continuation, or safety-status notes"]
      : []),
    ...(componentAuditEvidence.present
      ? ["review component/release audit finding with component_status or explicit gap"]
      : []),
  ];
  const reasons = [
    ...(workflowEvidence.present ? ["review organism evidence"] : []),
    ...(workflowEvidence.routeGap ? ["review route-capability gap"] : []),
    ...(audit.incomplete ? ["review preflight constraints"] : []),
    ...(connectorTools.present ? ["review connector evidence"] : []),
    ...(schedulingSafetyEvidence.present ? ["review scheduling/safety evidence"] : []),
    ...(componentAuditEvidence.present ? ["review component evidence"] : []),
  ];
  return evidenceAdditions(objectiveAdditions, successCriteria, expectedEvidence, reasons);
}

export function capabilityMapEvidenceAdditions(input: TaskTreeEvidenceInput): CapabilityMapEvidenceAdditions {
  const audit = preflightAuditFinding(input);
  const connectorTools = connectorToolEvidence(input);
  const workflowEvidence = latestWorkflowOrganismEvidence(input);
  const organismControlPlane = environmentSnapshotEvidence(input, /organism control plane/iu);
  const taskTreeOrchestration = environmentSnapshotEvidence(input, /task-tree orchestration/iu);
  const backgroundLanes = environmentSnapshotEvidence(input, /background lanes/iu);
  const societyDirectSynthesis = environmentSnapshotEvidence(input, /society\/direct synthesis/iu);
  const memoryEvidence = environmentSnapshotEvidence(input, /^-\s*memory:/iu);
  const objectiveAdditions = [
    ...(organismControlPlane.present
      ? [` Include organism control-plane evidence from the environment snapshot: ${organismControlPlane.summary}.`]
      : []),
    ...(taskTreeOrchestration.present
      ? [` Include task-tree orchestration evidence from the environment snapshot: ${taskTreeOrchestration.summary}.`]
      : []),
    ...(backgroundLanes.present
      ? [` Include background-lane evidence from the environment snapshot: ${backgroundLanes.summary}.`]
      : []),
    ...(societyDirectSynthesis.present
      ? [` Include society/direct synthesis evidence from the environment snapshot: ${societyDirectSynthesis.summary}.`]
      : []),
    ...(memoryEvidence.present
      ? [` Include memory evidence from the environment snapshot: ${memoryEvidence.summary}.`]
      : []),
    ...(connectorTools.present
      ? [` Include connector app-tool mapping from the environment snapshot: ${connectorTools.summary}.`]
      : []),
    ...(workflowEvidence.present
      ? [` Reuse latest workflow organism evidence before duplicating coverage: ${workflowEvidence.summary}.`]
      : []),
    ...(workflowEvidence.routeGap
      ? [` Map latest workflow route-capability gap before claiming full organism execution: ${workflowEvidence.summary}.`]
      : []),
    ...(audit.incomplete
      ? [` Include organism_status preflight audit constraints before downstream work: ${audit.details.join("; ")}.`]
      : []),
  ];
  const successCriteria = [
    ...(organismControlPlane.present
      ? ["Visible organism control-plane tools are mapped before full-organism readiness claims."]
      : []),
    ...(taskTreeOrchestration.present
      ? ["Visible task-tree orchestration tools are mapped to dependency planning, receipt recovery, or bounded drive decisions."]
      : []),
    ...(backgroundLanes.present
      ? ["Visible background-lane tools are mapped to researcher/coder task distribution before implementation claims."]
      : []),
    ...(societyDirectSynthesis.present
      ? ["Visible society/direct synthesis tools are mapped to elastic society, delegated society, or direct-coordinator work."]
      : []),
    ...(memoryEvidence.present
      ? ["Visible memory tools are mapped to recall/write/forget decisions before durable-context claims."]
      : []),
    ...(connectorTools.present
      ? ["Visible app-specific connector tools are mapped to the task before claiming connector-dependent capability."]
      : []),
    ...(audit.incomplete
      ? ["False, unknown, or missing organism_status preflight fields are mapped to explicit planning constraints."]
      : []),
    ...(workflowEvidence.present
      ? ["Latest workflow organism evidence is reused as prior coverage before new capability gaps are claimed."]
      : []),
    ...(workflowEvidence.routeGap
      ? ["Background, direct, and at least one society execution route are mapped from executionCapabilities before full organism execution claims."]
      : []),
  ];
  const expectedEvidence = [
    ...(organismControlPlane.present
      ? ["organism control-plane map with visible status tools and readiness boundaries"]
      : []),
    ...(taskTreeOrchestration.present
      ? ["task-tree orchestration map with visible planning, receipt, and drive tools"]
      : []),
    ...(backgroundLanes.present
      ? ["background-lane distribution map with visible researcher/coder work tools"]
      : []),
    ...(societyDirectSynthesis.present
      ? ["society/direct synthesis map with visible elastic/delegated/direct handoff tools"]
      : []),
    ...(memoryEvidence.present
      ? ["memory capability map with visible recall/write/forget tools and durable-context decision"]
      : []),
    ...(connectorTools.present
      ? ["connector app-tool map with canonical connector ids and visible MCP tool names"]
      : []),
    ...(audit.incomplete
      ? ["organism_status preflight audit constraints and missing readiness facts"]
      : []),
    ...(workflowEvidence.present
      ? ["latest workflow organism evidence reuse summary with remaining capability gaps"]
      : []),
    ...(workflowEvidence.routeGap
      ? ["execution-route capability map with background/direct/society availability and missing route boundary"]
      : []),
  ];
  const reasons = [
    ...(organismControlPlane.present ? ["organism control-plane evidence"] : []),
    ...(taskTreeOrchestration.present ? ["task-tree orchestration evidence"] : []),
    ...(backgroundLanes.present ? ["background-lane evidence"] : []),
    ...(societyDirectSynthesis.present ? ["society/direct synthesis evidence"] : []),
    ...(memoryEvidence.present ? ["memory evidence"] : []),
    ...(connectorTools.present ? ["connector app-tool capability evidence"] : []),
    ...(workflowEvidence.present ? ["latest organism evidence"] : []),
    ...(workflowEvidence.routeGap ? ["route-capability gap"] : []),
    ...(audit.incomplete ? ["preflight audit constraints"] : []),
  ];
  return evidenceAdditions(objectiveAdditions, successCriteria, expectedEvidence, reasons);
}

export function distributionWorkstreamEvidenceAdditions(input: TaskTreeEvidenceInput): DistributionWorkstreamEvidenceAdditions {
  const taskTreeOrchestration = environmentSnapshotEvidence(input, /task-tree orchestration/iu);
  const backgroundLanes = environmentSnapshotEvidence(input, /background lanes/iu);
  const societyDirectSynthesis = environmentSnapshotEvidence(input, /society\/direct synthesis/iu);
  const workflowEvidence = latestWorkflowOrganismEvidence(input);
  const objectiveAdditions = [
    ...(taskTreeOrchestration.present
      ? [` Include task-tree orchestration workstream evidence from the environment snapshot: ${taskTreeOrchestration.summary}.`]
      : []),
    ...(backgroundLanes.present
      ? [` Include background-lane workstream evidence from the environment snapshot: ${backgroundLanes.summary}.`]
      : []),
    ...(societyDirectSynthesis.present
      ? [` Include society/direct synthesis workstream evidence from the environment snapshot: ${societyDirectSynthesis.summary}.`]
      : []),
    ...(workflowEvidence.routeGap
      ? [` Resolve latest workflow route-capability gap in distribution workstream: ${workflowEvidence.summary}.`]
      : []),
  ];
  const successCriteria = [
    ...(taskTreeOrchestration.present
      ? ["Visible task-tree orchestration tools are assigned to dependency planning, receipt recovery, or bounded drive decisions."]
      : []),
    ...(backgroundLanes.present
      ? ["Visible background-lane tools are assigned to isolated researcher/coder team distribution."]
      : []),
    ...(societyDirectSynthesis.present
      ? ["Visible society/direct synthesis tools are assigned to elastic society, delegated society, or direct-coordinator handoff decisions."]
      : []),
    ...(workflowEvidence.routeGap
      ? ["Distribution workstream explicitly maps background, direct, and at least one society execution route before full execution claims."]
      : []),
  ];
  const expectedEvidence = [
    ...(taskTreeOrchestration.present
      ? ["distribution workstream task-tree map with visible planning, receipt, and drive tools"]
      : []),
    ...(backgroundLanes.present
      ? ["distribution workstream background-lane map with visible researcher/coder launch tools"]
      : []),
    ...(societyDirectSynthesis.present
      ? ["distribution workstream society/direct map with visible elastic/delegated/direct handoff tools"]
      : []),
    ...(workflowEvidence.routeGap
      ? ["distribution workstream route-capability repair map for partial execution routes"]
      : []),
  ];
  const reasons = [
    ...(taskTreeOrchestration.present ? ["distribution task-tree evidence"] : []),
    ...(backgroundLanes.present ? ["distribution background-lane evidence"] : []),
    ...(societyDirectSynthesis.present ? ["distribution society/direct evidence"] : []),
    ...(workflowEvidence.routeGap ? ["distribution route-capability gap"] : []),
  ];
  return evidenceAdditions(objectiveAdditions, successCriteria, expectedEvidence, reasons);
}

export function componentWorkstreamEvidenceAdditions(input: TaskTreeEvidenceInput): ComponentWorkstreamEvidenceAdditions {
  const connectorTools = connectorToolEvidence(input);
  const componentAuditEvidence = environmentSnapshotEvidence(input, /component\/release audit/iu);
  const schedulingSafetyEvidence = environmentSnapshotEvidence(input, /scheduling and safety/iu);
  const objectiveAdditions = [
    ...(connectorTools.present
      ? [` Include connector app-tool workstream evidence from the environment snapshot: ${connectorTools.summary}.`]
      : []),
    ...(componentAuditEvidence.present
      ? [` Include component/release-audit workstream evidence from the environment snapshot: ${componentAuditEvidence.summary}.`]
      : []),
    ...(schedulingSafetyEvidence.present
      ? [` Include scheduling/safety workstream evidence from the environment snapshot: ${schedulingSafetyEvidence.summary}.`]
      : []),
  ];
  const successCriteria = [
    ...(connectorTools.present
      ? ["Visible connector app tools are mapped to component/tool work before connector-dependent claims."]
      : []),
    ...(componentAuditEvidence.present
      ? ["Visible component/release audit tools are assigned before full-stack component integration claims."]
      : []),
    ...(schedulingSafetyEvidence.present
      ? ["Visible scheduling and safety tools are assigned before autonomous continuation, merge, or safety claims."]
      : []),
  ];
  const expectedEvidence = [
    ...(connectorTools.present
      ? ["component workstream connector app-tool map with canonical connector ids"]
      : []),
    ...(componentAuditEvidence.present
      ? ["component workstream release-audit map with component_status or explicit gap"]
      : []),
    ...(schedulingSafetyEvidence.present
      ? ["component workstream scheduling/safety map with approval, sandbox, merge, or safety-status notes"]
      : []),
  ];
  const reasons = [
    ...(connectorTools.present ? ["component connector evidence"] : []),
    ...(componentAuditEvidence.present ? ["component audit evidence"] : []),
    ...(schedulingSafetyEvidence.present ? ["component safety evidence"] : []),
  ];
  return evidenceAdditions(objectiveAdditions, successCriteria, expectedEvidence, reasons);
}

export function memoryWorkstreamEvidenceAdditions(input: TaskTreeEvidenceInput): MemoryWorkstreamEvidenceAdditions {
  const memoryEvidence = environmentSnapshotEvidence(input, /^-\s*memory:/iu);
  const objectiveAdditions = [
    ...(memoryEvidence.present
      ? [` Include memory workstream evidence from the environment snapshot: ${memoryEvidence.summary}.`]
      : []),
  ];
  const successCriteria = [
    ...(memoryEvidence.present
      ? ["Visible memory tools are assigned to durable-context, recall, write, forget, or explicit no-op decisions."]
      : []),
  ];
  const expectedEvidence = [
    ...(memoryEvidence.present
      ? ["memory workstream map with visible recall/write/forget tools and durable-context decision"]
      : []),
  ];
  const reasons = [
    ...(memoryEvidence.present ? ["memory workstream evidence"] : []),
  ];
  return evidenceAdditions(objectiveAdditions, successCriteria, expectedEvidence, reasons);
}

export function runtimeOrganEvidenceAdditions(input: TaskTreeEvidenceInput): RuntimeOrganEvidenceAdditions {
  const frameworkTools = environmentSnapshotEvidence(input, /framework\/tool-forge organs/iu);
  const realtimeTools = environmentSnapshotEvidence(input, /realtime\/session continuity/iu);
  const objectiveAdditions = [
    ...(frameworkTools.present
      ? [` Include framework/tool-forge evidence from the environment snapshot: ${frameworkTools.summary}.`]
      : []),
    ...(realtimeTools.present
      ? [` Include realtime/session-continuity evidence from the environment snapshot: ${realtimeTools.summary}.`]
      : []),
  ];
  const successCriteria = [
    ...(frameworkTools.present
      ? ["Visible framework/tool-forge tools are assigned to runtime adaptation, tool-skill reuse, or explicit no-op decisions."]
      : []),
    ...(realtimeTools.present
      ? ["Visible realtime/session-continuity tools are assigned before claiming live-session readiness."]
      : []),
  ];
  const expectedEvidence = [
    ...(frameworkTools.present
      ? ["framework/tool-forge organ map with visible tool names and reuse/safety notes"]
      : []),
    ...(realtimeTools.present
      ? ["realtime/session-continuity organ map with visible tool names and handoff/readiness notes"]
      : []),
  ];
  const reasons = [
    ...(frameworkTools.present ? ["framework/tool-forge evidence"] : []),
    ...(realtimeTools.present ? ["realtime/session-continuity evidence"] : []),
  ];
  return evidenceAdditions(objectiveAdditions, successCriteria, expectedEvidence, reasons);
}

export function connectorToolEvidence(input: TaskTreeEvidenceInput): {
  readonly present: boolean;
  readonly summary: string;
} {
  const snapshot = input.environmentSnapshot ?? "";
  const line = snapshot
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .find((entry) => /connector app tools/iu.test(entry));
  if (line === undefined) {
    return { present: false, summary: "" };
  }
  return { present: true, summary: textStart(line.replace(/^-\s*/u, ""), 300) };
}

export function preflightAuditNeedsCapabilityMapping(input: TaskTreeEvidenceInput): boolean {
  return preflightAuditFinding(input).incomplete;
}

export function appendObjectiveAdditions(objective: string, additions: readonly string[]): string {
  return additions.reduce((next, addition) => {
    const marker = addition.trim();
    return next.includes(marker) ? next : next + addition;
  }, objective);
}

function environmentSnapshotEvidence(input: TaskTreeEvidenceInput, pattern: RegExp): {
  readonly present: boolean;
  readonly summary: string;
} {
  const snapshot = input.environmentSnapshot ?? "";
  const line = snapshot
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .find((entry) => {
      pattern.lastIndex = 0;
      return pattern.test(entry);
    });
  if (line === undefined) {
    return { present: false, summary: "" };
  }
  return { present: true, summary: textStart(line.replace(/^-\s*/u, ""), 300) };
}

function latestWorkflowOrganismEvidence(input: TaskTreeEvidenceInput): LatestWorkflowOrganismEvidence {
  const snapshot = input.environmentSnapshot ?? "";
  const lines = snapshot
    .split(/\r?\n/u)
    .map((entry) => entry.trim());
  const line = lines.find((entry) => /^-\s*latest workflow organism evidence:/iu.test(entry)) ??
    lines.find((entry) => /latest workflow organism evidence/iu.test(entry));
  if (line === undefined) {
    return { present: false, summary: "", routeGap: false };
  }
  const summary = textStart(line.replace(/^-\s*/u, ""), 300);
  return {
    present: true,
    summary,
    routeGap: /\broutes\s+(partial|missing)\b/iu.test(summary),
  };
}

function preflightAuditFinding(input: TaskTreeEvidenceInput): {
  readonly present: boolean;
  readonly incomplete: boolean;
  readonly details: readonly string[];
} {
  const audit = workflowOrganismPreflightAuditFromSnapshot(input.environmentSnapshot);
  if (audit === undefined) {
    return { present: false, incomplete: false, details: [] };
  }
  return {
    present: true,
    incomplete: !audit.clean,
    details: audit.details.slice(0, 6),
  };
}

function evidenceAdditions(
  objectiveAdditions: readonly string[],
  successCriteria: readonly string[],
  expectedEvidence: readonly string[],
  reasons: readonly string[],
): NodeEvidenceAdditions {
  return {
    present: objectiveAdditions.length > 0 || successCriteria.length > 0 || expectedEvidence.length > 0,
    objectiveAdditions,
    successCriteria,
    expectedEvidence,
    reasons,
  };
}
import { textStart } from "../society/text-start.js";
