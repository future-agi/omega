import {
  AutoCapabilityResolver,
  DynamicCapabilityProvisioner,
  type AutoCapabilityPlan,
  type CapabilityRegistrySnapshot,
  type CapabilityTelemetryEvent,
  type ProvisioningHooks,
  type ProvisioningPolicy,
  type ProvisioningReport,
} from "@omega/core";

export interface CapabilityStatusUpdate {
  readonly level: "info" | "warn";
  readonly message: string;
  readonly event?: CapabilityTelemetryEvent;
}

export interface CapabilityStatusSink {
  readonly emitStatus: (update: CapabilityStatusUpdate) => void;
}

export interface AutoCapabilityBridgeOptions {
  readonly policy?: ProvisioningPolicy;
  readonly hooks?: Omit<ProvisioningHooks, "onEvent">;
  readonly sink?: CapabilityStatusSink;
}

export interface AutoCapabilityBridgeResult {
  readonly plan: AutoCapabilityPlan;
  readonly report: ProvisioningReport;
  readonly statusLine: string | null;
}

export class AutoCapabilityBridge {
  private readonly resolver = new AutoCapabilityResolver();
  private readonly provisioner: DynamicCapabilityProvisioner;
  private readonly hooks: Omit<ProvisioningHooks, "onEvent">;
  private readonly sink: CapabilityStatusSink | undefined;

  constructor(options: AutoCapabilityBridgeOptions = {}) {
    this.provisioner = new DynamicCapabilityProvisioner(options.policy);
    this.hooks = options.hooks ?? {};
    this.sink = options.sink;
  }

  async prepareForRequest(
    request: string,
    registry: CapabilityRegistrySnapshot,
  ): Promise<AutoCapabilityBridgeResult> {
    const plan = this.resolver.resolve(request, registry);
    const report = await this.provisioner.execute(plan, {
      ...this.hooks,
      onEvent: (event) => {
        if (event.type === "capability:provisioned") {
          this.sink?.emitStatus({
            level: "info",
            message: `Auto-enabled ${event.target}`,
            event,
          });
        } else if (event.type === "capability:forged") {
          this.sink?.emitStatus({
            level: "info",
            message: `Synthesized tool ${event.target}`,
            event,
          });
        } else if (event.type === "capability:blocked") {
          this.sink?.emitStatus({
            level: "warn",
            message: `Capability ${event.target} blocked: ${event.reason}`,
            event,
          });
        }
      },
    });

    const enabled = [...report.provisionedTargets, ...report.forgedTargets];
    let statusLine: string | null = null;
    if (enabled.length > 0) {
      statusLine = `Auto-enabled ${enabled.join(" + ")}`;
    } else if (report.blockedTargets.length > 0) {
      statusLine = `Approval or policy required for ${report.blockedTargets.join(", ")}`;
    }

    if (statusLine) {
      this.sink?.emitStatus({
        level: enabled.length > 0 ? "info" : "warn",
        message: statusLine,
      });
    }

    return { plan, report, statusLine };
  }
}
