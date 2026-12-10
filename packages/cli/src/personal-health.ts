import type { PersonalAgentProcessRecord } from "@omega/core";
import type { PersonalServicePlan } from "./personal-service.js";

export type PersonalHealthStatus = "healthy" | "degraded" | "unhealthy";
export type PersonalHealthCheckStatus = "pass" | "warn" | "fail";

export interface PersonalHealthCheck {
  readonly id: string;
  readonly status: PersonalHealthCheckStatus;
  readonly message: string;
  readonly metadata?: Record<string, unknown>;
}

export interface PersonalServerProbe {
  readonly checked: boolean;
  readonly ok: boolean;
  readonly status?: number;
  readonly error?: string;
}

export interface PersonalHealthReport {
  readonly status: PersonalHealthStatus;
  readonly processId?: string;
  readonly agentId?: string;
  readonly servicePath?: string;
  readonly serverUrl?: string;
  readonly heartbeatAgeMs?: number;
  readonly checks: readonly PersonalHealthCheck[];
}

export interface PersonalHealthInput {
  readonly record?: PersonalAgentProcessRecord;
  readonly now?: Date;
  readonly heartbeatStaleMs?: number;
  readonly serverProbe?: PersonalServerProbe;
  readonly service?: {
    readonly plan: PersonalServicePlan;
    readonly artifactExists: boolean;
    readonly required?: boolean;
  };
}

const DEFAULT_HEARTBEAT_STALE_MS = 30_000;

export function createPersonalHealthReport(input: PersonalHealthInput): PersonalHealthReport {
  const checks: PersonalHealthCheck[] = [];
  const record = input.record;
  const nowMs = (input.now ?? new Date()).getTime();
  const heartbeatStaleMs = input.heartbeatStaleMs ?? DEFAULT_HEARTBEAT_STALE_MS;

  if (!record) {
    checks.push({
      id: "process.record",
      status: "fail",
      message: "No personal process record was found."
    });
  } else {
    checks.push({
      id: "process.status",
      status: record.status === "running" || record.status === "starting" ? "pass" : "fail",
      message: `Process status is ${record.status}.`,
      metadata: { status: record.status, pid: record.pid ?? null }
    });

    const heartbeatAgeMs = record.heartbeatAt !== undefined ? Math.max(0, nowMs - Date.parse(record.heartbeatAt)) : undefined;
    if (heartbeatAgeMs === undefined || !Number.isFinite(heartbeatAgeMs)) {
      checks.push({
        id: "process.heartbeat",
        status: "fail",
        message: "No valid heartbeat timestamp is available."
      });
    } else {
      checks.push({
        id: "process.heartbeat",
        status: heartbeatAgeMs <= heartbeatStaleMs ? "pass" : "fail",
        message:
          heartbeatAgeMs <= heartbeatStaleMs
            ? `Heartbeat is fresh (${heartbeatAgeMs}ms old).`
            : `Heartbeat is stale (${heartbeatAgeMs}ms old, threshold ${heartbeatStaleMs}ms).`,
        metadata: { heartbeatAt: record.heartbeatAt, heartbeatAgeMs, heartbeatStaleMs }
      });
    }

    if (record.serverUrl === undefined) {
      checks.push({
        id: "server.url",
        status: "warn",
        message: "No server URL is recorded for this personal process."
      });
    } else {
      checks.push({
        id: "server.url",
        status: "pass",
        message: `Server URL is ${record.serverUrl}.`,
        metadata: { serverUrl: record.serverUrl }
      });
    }

    if (input.serverProbe?.checked) {
      checks.push({
        id: "server.health",
        status: input.serverProbe.ok ? "pass" : "fail",
        message: input.serverProbe.ok
          ? `Server health probe passed${input.serverProbe.status !== undefined ? ` with HTTP ${input.serverProbe.status}` : ""}.`
          : `Server health probe failed${input.serverProbe.error ? `: ${input.serverProbe.error}` : ""}.`,
        metadata: {
          status: input.serverProbe.status ?? null,
          error: input.serverProbe.error ?? null
        }
      });
    } else if (record.serverUrl !== undefined) {
      checks.push({
        id: "server.health",
        status: "warn",
        message: "Server health probe was not run."
      });
    }
  }

  if (input.service !== undefined) {
    checks.push({
      id: "service.artifact",
      status: input.service.artifactExists ? "pass" : input.service.required ? "fail" : "warn",
      message: input.service.artifactExists
        ? `Service artifact exists at ${input.service.plan.installPath}.`
        : `Service artifact is missing at ${input.service.plan.installPath}.`,
      metadata: {
        platform: input.service.plan.platform,
        label: input.service.plan.label,
        installPath: input.service.plan.installPath,
        required: input.service.required ?? false
      }
    });
  }

  return {
    status: aggregateStatus(checks),
    ...(record !== undefined ? { processId: record.id, agentId: record.agentId } : {}),
    ...(record?.serverUrl !== undefined ? { serverUrl: record.serverUrl } : {}),
    ...(record?.heartbeatAt !== undefined && Number.isFinite(nowMs - Date.parse(record.heartbeatAt))
      ? { heartbeatAgeMs: Math.max(0, nowMs - Date.parse(record.heartbeatAt)) }
      : {}),
    ...(input.service !== undefined ? { servicePath: input.service.plan.installPath } : {}),
    checks
  };
}

export function formatPersonalHealthReport(report: PersonalHealthReport): string {
  return [
    `Omega personal health: ${report.status}`,
    report.processId ? `Process: ${report.processId}` : undefined,
    report.agentId ? `Agent: ${report.agentId}` : undefined,
    report.serverUrl ? `Server: ${report.serverUrl}` : undefined,
    report.servicePath ? `Service: ${report.servicePath}` : undefined,
    ...report.checks.map((check) => `- ${check.status.toUpperCase()} ${check.id}: ${check.message}`)
  ].filter((line): line is string => line !== undefined).join("\n");
}

function aggregateStatus(checks: readonly PersonalHealthCheck[]): PersonalHealthStatus {
  if (checks.some((check) => check.status === "fail")) {
    return "unhealthy";
  }
  if (checks.some((check) => check.status === "warn")) {
    return "degraded";
  }
  return "healthy";
}
