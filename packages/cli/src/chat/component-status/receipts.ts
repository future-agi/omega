import type { JsonObject, JsonValue, ToolDefinition } from "@omega/core";
import { buildChatM1ComponentReleaseManifest } from "../component-release.js";
import { visibleStatusOrgans } from "../status-organ-catalog.js";
import { latestWorkflowStatusBase, workflowReceiptSignals } from "../workflow-status-evidence.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";
import { CHAT_COMPONENT_STATUS_ROUTE_GROUPS } from "./route-groups.js";
import { CHAT_COMPONENT_STATUS_TOOL_PROTOCOL } from "./types.js";

interface ComponentStatusReceiptInput {
  readonly tools: readonly ToolDefinition[];
  readonly lastWorkflowReceipt?: ChatWorkflowTurnReceipt;
}

export function componentStatusReceipt(input: ComponentStatusReceiptInput): JsonValue {
  const manifest = buildChatM1ComponentReleaseManifest(CHAT_COMPONENT_STATUS_ROUTE_GROUPS, {
    sourceCommand: "/readiness --json",
  });
  const toolRows = input.tools
    .map((tool) => ({
      name: tool.name,
      readOnly: tool.annotations?.readOnly === true,
      risk: tool.annotations?.risk ?? "unspecified",
    }))
    .sort((left, right) => left.name.localeCompare(right.name));

  return {
    ok: true,
    protocol: CHAT_COMPONENT_STATUS_TOOL_PROTOCOL,
    capability: "component/release audit",
    release: {
      protocol: manifest.protocol,
      status: manifest.status,
      label: manifest.releaseLabel,
      version: manifest.version,
      ownerRoute: manifest.ownerRoute,
      coverage: manifest.coverage,
      missingDefinitions: [...manifest.missingDefinitions],
      missingRouteGroups: [...manifest.missingRouteGroups],
      userValueAudit: {
        status: manifest.userValueAudit.status,
        covered: manifest.userValueAudit.covered,
        total: manifest.userValueAudit.total,
      },
      endToEndWiringAudit: {
        status: manifest.endToEndWiringAudit.status,
        covered: manifest.endToEndWiringAudit.covered,
        total: manifest.endToEndWiringAudit.total,
      },
      commandRegistrationProof: {
        status: manifest.commandRegistrationProof.status,
        registered: manifest.commandRegistrationProof.registered,
        expected: manifest.commandRegistrationProof.expected,
        missing: manifest.commandRegistrationProof.missing,
        missingCommands: [...manifest.commandRegistrationProof.missingCommands],
      },
      focusedTestProof: {
        status: manifest.focusedTestProof.status,
        readyComponents: manifest.focusedTestProof.readyComponents,
        totalComponents: manifest.focusedTestProof.totalComponents,
      },
      components: manifest.components.map((component) => ({
        id: component.id,
        label: component.label,
        status: component.status,
        wired: component.wired,
        summary: component.summary,
        nextCommand: component.userValueAudit.nextCommand,
        inspectCommands: [...component.endToEndWiringAudit.inspectCommands],
        workflowCommands: [...component.endToEndWiringAudit.workflowCommands],
      })),
    },
    localWiring: {
      status: manifest.localWiringAudit.status,
      requiredAreas: manifest.localWiringAudit.requiredAreas,
      wired: manifest.localWiringAudit.wired,
      needsAction: manifest.localWiringAudit.needsAction,
      areas: manifest.userWiringAudit.visibleRoutes.map((route) => ({
        id: route.id,
        label: route.label,
        status: route.status,
        mode: route.mode,
        userOutcome: route.userOutcome,
        provesWith: route.provesWith,
        commands: [...route.commands],
      })),
      backendBoundaries: manifest.userWiringAudit.backendBoundaries.map((boundary) => ({
        id: boundary.id,
        label: boundary.label,
        status: boundary.status,
        defaultSurface: boundary.defaultSurface,
        reason: boundary.reason,
        localFallback: [...boundary.localFallback],
      })),
    },
    modelTools: {
      total: toolRows.length,
      readOnly: toolRows.filter((tool) => tool.readOnly).length,
      writesOrActs: toolRows.filter((tool) => !tool.readOnly).length,
      names: toolRows.map((tool) => tool.name),
      statusOrgans: visibleStatusOrgans(toolRows.map((tool) => tool.name)),
    },
    latestWorkflow: latestWorkflowComponentStatus(input.lastWorkflowReceipt, {
      releaseStatus: manifest.status,
      releaseReady: manifest.coverage.ready,
      releaseTotal: manifest.coverage.total,
      localWiringStatus: manifest.localWiringAudit.status,
      localWiringWired: manifest.localWiringAudit.wired,
      localWiringRequired: manifest.localWiringAudit.requiredAreas,
      modelStatusOrgans: visibleStatusOrgans(toolRows.map((tool) => tool.name)),
    }),
    commands: {
      components: "/components --json",
      capabilities: "/capabilities --json",
      tools: "/tools --json",
      readiness: "/readiness --json",
      framework: "/framework --json",
      now: "/now --json",
      handoff: "/handoff --json",
    },
    nextActions: componentNextActions({
      releaseStatus: manifest.status,
      localWiringStatus: manifest.localWiringAudit.status,
      missingDefinitions: manifest.missingDefinitions.length,
      missingRouteGroups: manifest.missingRouteGroups.length,
      needsAction: manifest.localWiringAudit.needsAction,
    }),
    safety: {
      readOnly: true,
      noImplicitNetwork: true,
      runsCommands: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      startsModelTurn: false,
    },
  } satisfies JsonValue;
}

function componentNextActions(input: {
  readonly releaseStatus: string;
  readonly localWiringStatus: string;
  readonly missingDefinitions: number;
  readonly missingRouteGroups: number;
  readonly needsAction: number;
}): string[] {
  const actions: string[] = [];
  if (input.releaseStatus !== "ready") {
    actions.push("Do not claim full component/release readiness until component_status release.status is ready.");
  }
  if (input.localWiringStatus !== "ready" || input.needsAction > 0) {
    actions.push("Do not claim full-stack local chat integration until component_status localWiring is ready.");
  }
  if (input.missingDefinitions > 0 || input.missingRouteGroups > 0) {
    actions.push("Repair missing component definitions or route groups before using component_status as release proof.");
  }
  return actions.length > 0
    ? actions
    : ["Component release and local wiring are ready; ground full-stack chat integration claims in component_status and focused receipts."];
}

function latestWorkflowComponentStatus(
  receipt: ChatWorkflowTurnReceipt | undefined,
  posture: {
    readonly releaseStatus: string;
    readonly releaseReady: number;
    readonly releaseTotal: number;
    readonly localWiringStatus: string;
    readonly localWiringWired: number;
    readonly localWiringRequired: number;
    readonly modelStatusOrgans: readonly string[];
  },
): JsonObject {
  if (receipt === undefined) {
    return latestWorkflowStatusBase(receipt);
  }
  const workflowSignals = workflowReceiptSignals(
    receipt,
    /component|release|readiness|wiring|route|surface|feature|full-stack|chat[- ]?os|integration|handoff|local/iu,
  );
  return {
    ...latestWorkflowStatusBase(receipt),
    componentEvidence: {
      workflowSignals,
      planningContextMentionsComponents: workflowSignals.length > 0,
      currentReleaseStatus: posture.releaseStatus,
      currentReleaseCoverage: {
        ready: posture.releaseReady,
        total: posture.releaseTotal,
      },
      currentLocalWiringStatus: posture.localWiringStatus,
      currentLocalWiring: {
        wired: posture.localWiringWired,
        required: posture.localWiringRequired,
      },
      currentStatusOrgans: [...posture.modelStatusOrgans],
      contentIncluded: false,
    },
  };
}
