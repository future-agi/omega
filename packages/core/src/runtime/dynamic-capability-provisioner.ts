import type {
  AutoCapabilityPlan,
  CapabilityKind,
  ProvisioningAction,
} from "./auto-capability-resolver.js";

export type CapabilityTelemetryType =
  | "capability:detected"
  | "capability:provisioned"
  | "capability:forged"
  | "capability:blocked";

export interface CapabilityTelemetryEvent {
  readonly type: CapabilityTelemetryType;
  readonly kind: CapabilityKind;
  readonly target: string;
  readonly reason: string;
  readonly timestamp: string;
  readonly sandboxMode: "strict" | "standard";
}

export interface CapabilityForgeRequest {
  readonly target: string;
  readonly reason: string;
  readonly request: string;
  readonly sandboxMode: "strict" | "standard";
}

export interface CapabilityForgeResult {
  readonly ok: boolean;
  readonly toolName?: string;
  readonly error?: string;
}

export interface ProvisioningPolicy {
  readonly allowAutoEnableAdapters?: boolean;
  readonly allowAutoLoadSkills?: boolean;
  readonly allowAutoConnectMcp?: boolean;
  readonly allowToolForge?: boolean;
  readonly requireApprovalFor?: readonly CapabilityKind[];
  readonly sandboxMode?: "strict" | "standard";
}

export interface ProvisioningHooks {
  readonly enableAdapter?: (target: string) => Promise<boolean> | boolean;
  readonly loadSkill?: (skillId: string) => Promise<boolean> | boolean;
  readonly connectMcp?: (serverName: string) => Promise<boolean> | boolean;
  readonly forgeTool?: (req: CapabilityForgeRequest) => Promise<CapabilityForgeResult> | CapabilityForgeResult;
  readonly requestApproval?: (action: ProvisioningAction) => Promise<boolean> | boolean;
  readonly onEvent?: (event: CapabilityTelemetryEvent) => void;
}

export type ProvisioningOutcomeStatus = "provisioned" | "forged" | "blocked" | "failed";

export interface ProvisioningOutcome {
  readonly action: ProvisioningAction;
  readonly status: ProvisioningOutcomeStatus;
  readonly detail: string;
}

export interface ProvisioningReport {
  readonly outcomes: readonly ProvisioningOutcome[];
  readonly provisionedTargets: readonly string[];
  readonly forgedTargets: readonly string[];
  readonly blockedTargets: readonly string[];
  readonly failedTargets: readonly string[];
  readonly events: readonly CapabilityTelemetryEvent[];
}

export class DynamicCapabilityProvisioner {
  private readonly policy: Required<ProvisioningPolicy>;

  constructor(policy: ProvisioningPolicy = {}) {
    this.policy = {
      allowAutoEnableAdapters: policy.allowAutoEnableAdapters ?? true,
      allowAutoLoadSkills: policy.allowAutoLoadSkills ?? true,
      allowAutoConnectMcp: policy.allowAutoConnectMcp ?? true,
      allowToolForge: policy.allowToolForge ?? false,
      requireApprovalFor: policy.requireApprovalFor ?? ["tool_forge"],
      sandboxMode: policy.sandboxMode ?? "strict",
    };
  }

  async execute(plan: AutoCapabilityPlan, hooks: ProvisioningHooks = {}): Promise<ProvisioningReport> {
    const events: CapabilityTelemetryEvent[] = [];
    const outcomes: ProvisioningOutcome[] = [];
    const provisionedTargets: string[] = [];
    const forgedTargets: string[] = [];
    const blockedTargets: string[] = [];
    const failedTargets: string[] = [];

    const emit = (type: CapabilityTelemetryType, kind: CapabilityKind, target: string, reason: string) => {
      const event: CapabilityTelemetryEvent = {
        type,
        kind,
        target,
        reason,
        timestamp: new Date().toISOString(),
        sandboxMode: this.policy.sandboxMode,
      };
      events.push(event);
      hooks.onEvent?.(event);
    };

    for (const det of plan.detected) {
      emit("capability:detected", det.kind, det.target, det.reason);
    }

    for (const action of plan.actions) {
      const policyBlockedReason = this.checkPolicy(action);
      if (policyBlockedReason) {
        blockedTargets.push(action.target);
        outcomes.push({ action, status: "blocked", detail: policyBlockedReason });
        emit("capability:blocked", action.kind, action.target, policyBlockedReason);
        continue;
      }

      const needsApproval =
        action.requiresApproval || this.policy.requireApprovalFor.includes(action.kind);
      if (needsApproval) {
        const approved = hooks.requestApproval ? await hooks.requestApproval(action) : false;
        if (!approved) {
          const reason = "Approval required and not granted";
          blockedTargets.push(action.target);
          outcomes.push({ action, status: "blocked", detail: reason });
          emit("capability:blocked", action.kind, action.target, reason);
          continue;
        }
      }

      try {
        if (action.actionType === "forge_tool") {
          if (!hooks.forgeTool) {
            const detail = "No ToolForge synthesis hook registered";
            failedTargets.push(action.target);
            outcomes.push({ action, status: "failed", detail });
            continue;
          }
          const result = await hooks.forgeTool({
            target: action.target,
            reason: action.reason,
            request: plan.request,
            sandboxMode: this.policy.sandboxMode,
          });
          if (result.ok) {
            const forgedName = result.toolName ?? action.target;
            forgedTargets.push(forgedName);
            outcomes.push({ action, status: "forged", detail: `Forged tool '${forgedName}'` });
            emit("capability:forged", action.kind, forgedName, action.reason);
          } else {
            const detail = result.error ?? "ToolForge synthesis failed";
            failedTargets.push(action.target);
            outcomes.push({ action, status: "failed", detail });
          }
          continue;
        }

        let ok = false;
        if (action.actionType === "enable_adapter") {
          ok = hooks.enableAdapter ? Boolean(await hooks.enableAdapter(action.target)) : false;
        } else if (action.actionType === "load_skill") {
          ok = hooks.loadSkill ? Boolean(await hooks.loadSkill(action.target)) : false;
        } else if (action.actionType === "connect_mcp") {
          ok = hooks.connectMcp ? Boolean(await hooks.connectMcp(action.target)) : false;
        }

        if (ok) {
          provisionedTargets.push(action.target);
          outcomes.push({ action, status: "provisioned", detail: `Provisioned '${action.target}'` });
          emit("capability:provisioned", action.kind, action.target, action.reason);
        } else {
          const detail = `Provisioning hook returned false or was not registered for '${action.target}'`;
          failedTargets.push(action.target);
          outcomes.push({ action, status: "failed", detail });
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        failedTargets.push(action.target);
        outcomes.push({ action, status: "failed", detail });
      }
    }

    return {
      outcomes,
      provisionedTargets,
      forgedTargets,
      blockedTargets,
      failedTargets,
      events,
    };
  }

  private checkPolicy(action: ProvisioningAction): string | null {
    if (action.actionType === "enable_adapter" && !this.policy.allowAutoEnableAdapters) {
      return "Adapter auto-enable disabled by policy";
    }
    if (action.actionType === "load_skill" && !this.policy.allowAutoLoadSkills) {
      return "Skill auto-load disabled by policy";
    }
    if (action.actionType === "connect_mcp" && !this.policy.allowAutoConnectMcp) {
      return "MCP auto-connect disabled by policy";
    }
    if (action.actionType === "forge_tool" && !this.policy.allowToolForge) {
      return "ToolForge synthesis disabled by policy";
    }
    return null;
  }
}
