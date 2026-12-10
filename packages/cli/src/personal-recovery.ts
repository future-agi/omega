import type { PersonalHealthReport, PersonalHealthStatus } from "./personal-health.js";
import type { PersonalServiceCommand, PersonalServicePlan } from "./personal-service.js";

export type PersonalRecoveryActionKind = "service.install" | "service.activate" | "supervisor.run" | "server.inspect";
export type PersonalRecoveryActionMode = "automatic" | "manual";

export interface PersonalRecoveryAction {
  readonly id: string;
  readonly kind: PersonalRecoveryActionKind;
  readonly mode: PersonalRecoveryActionMode;
  readonly reason: string;
  readonly writes?: string | undefined;
  readonly commands?: readonly PersonalServiceCommand[] | undefined;
}

export interface PersonalRecoveryPlan {
  readonly status: "clear" | "needs-action";
  readonly healthStatus: PersonalHealthStatus;
  readonly actions: readonly PersonalRecoveryAction[];
}

export interface PersonalRecoveryPlanInput {
  readonly health: PersonalHealthReport;
  readonly servicePlan?: PersonalServicePlan | undefined;
  readonly serviceArtifactExists?: boolean | undefined;
  readonly supervisorCommand?: PersonalServiceCommand | undefined;
  readonly activateService?: boolean | undefined;
}

export function createPersonalRecoveryPlan(input: PersonalRecoveryPlanInput): PersonalRecoveryPlan {
  const actions: PersonalRecoveryAction[] = [];
  const unhealthy = input.health.status !== "healthy";
  const failedChecks = new Set(input.health.checks.filter((check) => check.status === "fail").map((check) => check.id));
  const processOrServerFailed = ["process.record", "process.status", "process.heartbeat", "server.health"].some((id) => failedChecks.has(id));

  if (unhealthy && input.servicePlan !== undefined) {
    if (input.serviceArtifactExists === false) {
      actions.push({
        id: "service.install",
        kind: "service.install",
        mode: "automatic",
        reason: input.activateService
          ? "Install the missing process-manager artifact and activate it so the personal agent can restart outside this terminal."
          : "Install the missing process-manager artifact so the personal agent has a durable user-level supervisor.",
        writes: input.servicePlan.installPath,
        ...(input.activateService ? { commands: input.servicePlan.activateCommands } : {})
      });
    } else if (input.serviceArtifactExists === true && processOrServerFailed) {
      actions.push({
        id: "service.activate",
        kind: "service.activate",
        mode: input.activateService ? "automatic" : "manual",
        reason: input.activateService
          ? "Ask the user-level process manager to load or restart the personal agent service."
          : "The service artifact exists; pass --activate-service with --apply to load or restart it through the user-level process manager.",
        commands: input.servicePlan.activateCommands
      });
    }
  }

  if (processOrServerFailed && input.servicePlan === undefined && input.supervisorCommand !== undefined) {
    actions.push({
      id: "supervisor.run",
      kind: "supervisor.run",
      mode: "manual",
      reason: "Run the local supervisor directly or install a service artifact for terminal-independent operation.",
      commands: [input.supervisorCommand]
    });
  }

  if (failedChecks.has("server.health")) {
    actions.push({
      id: "server.inspect",
      kind: "server.inspect",
      mode: "manual",
      reason: "The server /health probe failed; inspect the personal process logs, model gateway credentials, and bound port before widening restart policy."
    });
  }

  return {
    status: actions.length === 0 ? "clear" : "needs-action",
    healthStatus: input.health.status,
    actions
  };
}

export function formatPersonalRecoveryPlan(plan: PersonalRecoveryPlan): string {
  const lines = [
    `Omega personal recovery: ${plan.status}`,
    `Health: ${plan.healthStatus}`
  ];

  if (plan.actions.length === 0) {
    lines.push("No recovery actions are required.");
    return lines.join("\n");
  }

  for (const action of plan.actions) {
    lines.push(`- ${action.mode.toUpperCase()} ${action.id}: ${action.reason}`);
    if (action.writes !== undefined) {
      lines.push(`  writes: ${action.writes}`);
    }
    for (const command of action.commands ?? []) {
      lines.push(`  command: ${shellPreview([command.command, ...command.args])}`);
    }
  }

  return lines.join("\n");
}

function shellPreview(parts: readonly string[]): string {
  return parts.map(shellQuote).join(" ");
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}
