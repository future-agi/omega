import type { JsonObject } from "@omega/core";

export type ChatWorkflowOrganismPreflightAuditValue = "yes" | "no" | "unknown";

export interface ChatWorkflowOrganismPreflightAudit {
  readonly clean: boolean;
  readonly fullCapabilityVisible: ChatWorkflowOrganismPreflightAuditValue;
  readonly taskTreeCoreReady: ChatWorkflowOrganismPreflightAuditValue;
  readonly statusOrgansReady: ChatWorkflowOrganismPreflightAuditValue;
  readonly threeLaneToolsReady: ChatWorkflowOrganismPreflightAuditValue;
  readonly browserDriverReady?: ChatWorkflowOrganismPreflightAuditValue;
  readonly missingStatusOrgans: readonly string[];
  readonly missingCoreTools: readonly string[];
  readonly missingBrowserTools?: readonly string[];
  readonly nextActions?: readonly string[];
  readonly details: readonly string[];
}

export interface WorkflowOrganismPreflightAuditSummaryOptions {
  readonly prefix?: string | false;
  readonly separator?: string;
  readonly includeNextAction?: boolean;
}

export interface WorkflowOrganismNextActionSummaryOptions {
  readonly prefix?: string | false;
  readonly maxLength?: number;
  readonly includeAdditionalCount?: boolean;
}

const AUDIT_MARKER = /latest organism_status preflight audit/iu;

export function workflowOrganismPreflightAuditFromSnapshot(
  snapshot: string | undefined,
): ChatWorkflowOrganismPreflightAudit | undefined {
  if (snapshot === undefined) {
    return undefined;
  }
  AUDIT_MARKER.lastIndex = 0;
  if (!AUDIT_MARKER.test(snapshot)) {
    return undefined;
  }

  const lines = snapshot
    .split(/\r?\n/u)
    .map((line) => line.trim().replace(/^-\s*/u, ""))
    .filter((line) => line.length > 0);
  const fullCapabilityVisible = auditValue(lines, "full capability visible");
  const taskTreeCoreReady = auditValue(lines, "task-tree core ready");
  const statusOrgansLine = auditLine(lines, "status organs ready");
  const statusOrgansReady = auditValueFromLine(statusOrgansLine);
  const threeLaneToolsReady = auditValue(lines, "three-lane tools ready");
  const browserDriverLine = auditLine(lines, "browser driver ready");
  const browserDriverReady = browserDriverLine === undefined ? undefined : auditValueFromLine(browserDriverLine);
  const nextActions = nextActionsFromLine(auditLine(lines, "organism_status next actions"));
  const missingStatusOrgans = missingValues(statusOrgansLine, /;\s*missing:\s*([^.;]+)/iu);
  const missingCoreTools = missingValues(auditLine(lines, "missing task-tree core tools"), /^missing task-tree core tools:\s*([^.;]+)/iu);
  const missingBrowserTools = missingValues(browserDriverLine, /;\s*missing:\s*([^.;]+)/iu);
  const computedDetails = [
    ...readinessDetail("full capability visible", fullCapabilityVisible),
    ...readinessDetail("task-tree core ready", taskTreeCoreReady),
    ...statusOrgansDetail(statusOrgansReady, missingStatusOrgans),
    ...readinessDetail("three-lane tools ready", threeLaneToolsReady),
    ...optionalReadinessDetail("browser driver ready", browserDriverReady, missingBrowserTools),
    ...(missingCoreTools.length > 0 ? [`missing task-tree core tools: ${missingCoreTools.join(", ")}`] : []),
  ];
  const details = [
    ...computedDetails,
    ...(computedDetails.length > 0 ? nextActionDetails(nextActions) : []),
  ];
  return {
    clean: computedDetails.length === 0,
    fullCapabilityVisible,
    taskTreeCoreReady,
    statusOrgansReady,
    threeLaneToolsReady,
    ...(browserDriverReady !== undefined ? { browserDriverReady } : {}),
    missingStatusOrgans,
    missingCoreTools,
    ...(missingBrowserTools.length > 0 ? { missingBrowserTools } : {}),
    ...(nextActions.length > 0 ? { nextActions } : {}),
    details: details.slice(0, 8),
  };
}

export function workflowOrganismPreflightAuditFromJsonObjects(
  values: readonly JsonObject[],
): ChatWorkflowOrganismPreflightAudit | undefined {
  for (const value of values) {
    const direct = workflowOrganismPreflightAuditFromJsonObject(jsonObjectField(value, "preflightAudit"));
    if (direct !== undefined) {
      return direct;
    }
    for (const snapshot of planningSnapshots(value)) {
      const audit = workflowOrganismPreflightAuditFromSnapshot(snapshot);
      if (audit !== undefined) {
        return audit;
      }
    }
  }
  return undefined;
}

export function workflowOrganismPreflightAuditFromJsonObject(
  value: JsonObject | undefined,
): ChatWorkflowOrganismPreflightAudit | undefined {
  if (value === undefined) {
    return undefined;
  }
  const fullCapabilityVisible = auditValueField(value, "fullCapabilityVisible");
  const taskTreeCoreReady = auditValueField(value, "taskTreeCoreReady");
  const statusOrgansReady = auditValueField(value, "statusOrgansReady");
  const threeLaneToolsReady = auditValueField(value, "threeLaneToolsReady");
  const browserDriverReady = auditValueFieldOptional(value, "browserDriverReady");
  const hasAuditField = typeof value.clean === "boolean" ||
    fullCapabilityVisible !== "unknown" ||
    taskTreeCoreReady !== "unknown" ||
    statusOrgansReady !== "unknown" ||
    threeLaneToolsReady !== "unknown" ||
    browserDriverReady !== undefined ||
    stringArrayField(value, "missingStatusOrgans").length > 0 ||
    stringArrayField(value, "missingCoreTools").length > 0 ||
    stringArrayField(value, "missingBrowserTools").length > 0;
  if (!hasAuditField) {
    return undefined;
  }
  const missingStatusOrgans = stringArrayField(value, "missingStatusOrgans");
  const missingCoreTools = stringArrayField(value, "missingCoreTools");
  const missingBrowserTools = stringArrayField(value, "missingBrowserTools");
  const nextActions = stringArrayField(value, "nextActions");
  const details = stringArrayField(value, "details");
  const computedDetails = [
    ...readinessDetail("full capability visible", fullCapabilityVisible),
    ...readinessDetail("task-tree core ready", taskTreeCoreReady),
    ...statusOrgansDetail(statusOrgansReady, missingStatusOrgans),
    ...readinessDetail("three-lane tools ready", threeLaneToolsReady),
    ...optionalReadinessDetail("browser driver ready", browserDriverReady, missingBrowserTools),
    ...(missingCoreTools.length > 0 ? [`missing task-tree core tools: ${missingCoreTools.join(", ")}`] : []),
  ];
  const defaultDetails = [
    ...computedDetails,
    ...(computedDetails.length > 0 ? nextActionDetails(nextActions) : []),
  ];
  return {
    clean: typeof value.clean === "boolean" ? value.clean : computedDetails.length === 0,
    fullCapabilityVisible,
    taskTreeCoreReady,
    statusOrgansReady,
    threeLaneToolsReady,
    ...(browserDriverReady !== undefined ? { browserDriverReady } : {}),
    missingStatusOrgans,
    missingCoreTools,
    ...(missingBrowserTools.length > 0 ? { missingBrowserTools } : {}),
    ...(nextActions.length > 0 ? { nextActions } : {}),
    details: (details.length > 0 ? details : defaultDetails).slice(0, 8),
  };
}

export function formatWorkflowOrganismPreflightAuditSummary(
  audit: ChatWorkflowOrganismPreflightAudit,
  options: WorkflowOrganismPreflightAuditSummaryOptions = {},
): string {
  const separator = options.separator ?? "; ";
  const summaryParts = [
    `full capability ${audit.fullCapabilityVisible}`,
    `task-tree ${audit.taskTreeCoreReady}`,
    `status organs ${audit.statusOrgansReady}`,
    `three-lane ${audit.threeLaneToolsReady}`,
    ...(audit.browserDriverReady !== undefined ? [`browser ${audit.browserDriverReady}`] : []),
    ...(audit.missingStatusOrgans.length > 0 ? [`missing status ${audit.missingStatusOrgans.join(",")}`] : []),
    ...(audit.missingCoreTools.length > 0 ? [`missing core ${audit.missingCoreTools.join(",")}`] : []),
    ...(audit.missingBrowserTools !== undefined && audit.missingBrowserTools.length > 0 ? [`missing browser ${audit.missingBrowserTools.join(",")}`] : []),
    `clean ${audit.clean ? "yes" : "no"}`,
  ];
  const nextAction = options.includeNextAction === true
    ? formatWorkflowOrganismNextActionSummary(audit.nextActions)
    : undefined;
  const summary = [
    ...summaryParts,
    ...(nextAction !== undefined ? [nextAction] : []),
  ].join(separator);
  if (options.prefix === false) {
    return summary;
  }
  return `${options.prefix ?? "preflight:"} ${summary}`;
}

export function formatWorkflowOrganismNextActionSummary(
  actions: readonly string[] | undefined,
  options: WorkflowOrganismNextActionSummaryOptions = {},
): string | undefined {
  const normalized = (actions ?? [])
    .map((action) => oneLine(action))
    .filter((action) => action.length > 0);
  const action = normalized[0];
  if (action === undefined) {
    return undefined;
  }
  const prefix = options.prefix === false ? "" : `${options.prefix ?? "next action"} `;
  const additional = options.includeAdditionalCount === false || normalized.length < 2
    ? ""
    : ` (+${normalized.length - 1})`;
  return `${prefix}${truncateText(action, options.maxLength ?? 180)}${additional}`;
}

export function workflowOrganismPreflightAuditAction(
  audit: ChatWorkflowOrganismPreflightAudit | undefined,
): string | undefined {
  if (audit === undefined || audit.clean) {
    return undefined;
  }
  const nextAction = audit.nextActions?.[0];
  const nextActionSuffix = nextAction !== undefined ? ` Next action: ${nextAction}` : "";
  return "organism_status preflight audit is incomplete (" +
    formatWorkflowOrganismPreflightAuditSummary(audit, { prefix: false }) +
    `);${nextActionSuffix} Do not claim full Omega organism readiness until organism_status is clean.`;
}

function planningSnapshots(value: JsonObject): readonly string[] {
  const snapshots = [
    planningContextSnapshot(value),
    planningContextSnapshot(jsonObjectField(value, "dispatch")),
    planningContextSnapshot(jsonObjectField(value, "drive")),
  ];
  return snapshots.filter((snapshot): snapshot is string => snapshot !== undefined);
}

function planningContextSnapshot(value: JsonObject | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const context = jsonObjectField(value, "planningContext");
  return context !== undefined ? stringField(context, "environmentSnapshot") : undefined;
}

function auditLine(lines: readonly string[], label: string): string | undefined {
  const pattern = new RegExp(`^${escapeRegExp(label)}\\s*:`, "iu");
  return lines.find((line) => {
    pattern.lastIndex = 0;
    return pattern.test(line);
  });
}

function auditValue(lines: readonly string[], label: string): ChatWorkflowOrganismPreflightAuditValue {
  return auditValueFromLine(auditLine(lines, label));
}

function auditValueFromLine(line: string | undefined): ChatWorkflowOrganismPreflightAuditValue {
  if (line === undefined) {
    return "unknown";
  }
  const match = /:\s*(yes|no|unknown)\b/iu.exec(line);
  const value = match?.[1]?.toLowerCase();
  return value === "yes" || value === "no" || value === "unknown" ? value : "unknown";
}

function auditValueField(value: JsonObject, key: string): ChatWorkflowOrganismPreflightAuditValue {
  const field = value[key];
  return field === "yes" || field === "no" || field === "unknown" ? field : "unknown";
}

function auditValueFieldOptional(value: JsonObject, key: string): ChatWorkflowOrganismPreflightAuditValue | undefined {
  const field = value[key];
  return field === "yes" || field === "no" || field === "unknown" ? field : undefined;
}

function stringArrayField(value: JsonObject, key: string): readonly string[] {
  const field = value[key];
  if (!Array.isArray(field)) {
    return [];
  }
  return field
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => entry.trim())
    .slice(0, 12);
}

function nextActionsFromLine(line: string | undefined): readonly string[] {
  if (line === undefined) {
    return [];
  }
  const raw = line.replace(/^organism_status next actions:\s*/iu, "").trim();
  if (raw.length === 0) {
    return [];
  }
  return raw
    .split(/\s+\|\|\s+/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .slice(0, 8);
}

function nextActionDetails(actions: readonly string[]): readonly string[] {
  return actions.slice(0, 4).map((action) => `organism_status next action: ${action}`);
}

function oneLine(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function truncateText(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  if (maxLength <= 3) {
    return textStart(value, Math.max(0, maxLength));
  }
  return `${textStart(value, maxLength - 3)}...`;
}

function missingValues(line: string | undefined, pattern: RegExp): readonly string[] {
  if (line === undefined) {
    return [];
  }
  pattern.lastIndex = 0;
  const match = pattern.exec(line);
  const raw = match?.[1];
  if (raw === undefined) {
    return [];
  }
  return raw
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
    .slice(0, 12);
}

function readinessDetail(
  label: string,
  value: ChatWorkflowOrganismPreflightAuditValue,
): readonly string[] {
  return value === "yes" ? [] : [`${label}: ${value}`];
}

function optionalReadinessDetail(
  label: string,
  value: ChatWorkflowOrganismPreflightAuditValue | undefined,
  missing: readonly string[],
): readonly string[] {
  if (value === undefined && missing.length === 0) {
    return [];
  }
  if (value === "yes" && missing.length === 0) {
    return [];
  }
  return [`${label}: ${value ?? "unknown"}${missing.length > 0 ? `; missing: ${missing.join(", ")}` : ""}`];
}

function statusOrgansDetail(
  value: ChatWorkflowOrganismPreflightAuditValue,
  missing: readonly string[],
): readonly string[] {
  if (value === "yes" && missing.length === 0) {
    return [];
  }
  return [`status organs ready: ${value}${missing.length > 0 ? `; missing: ${missing.join(", ")}` : ""}`];
}

function jsonObjectField(value: JsonObject, key: string): JsonObject | undefined {
  const field = value[key];
  return field !== null && typeof field === "object" && !Array.isArray(field) ? field : undefined;
}

function stringField(value: JsonObject, key: string): string | undefined {
  const field = value[key];
  return typeof field === "string" && field.trim().length > 0 ? field : undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
import { textStart } from "../society/text-start.js";
