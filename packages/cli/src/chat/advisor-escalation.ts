/**
 * Zero-flag EVC auto-routing & Advisor auto-escalation bridge for `omega chat` / TUI.
 */
import {
  type CognitiveRoutingDecision,
  type CognitiveWorkspaceSignals,
  type ReasoningEffortDropInput,
  detectReasoningEffortDrop,
  isAbstentionOrRefusalAnswer,
  isProviderRefusalError,
  routeTaskCognitively,
  shouldAutoEnableDeliberation,
} from "@omega/core";

export type AdvisorMode = "auto" | "panel" | "single" | "off";

export interface AdvisorEscalationSignal {
  readonly prompt?: string;
  readonly workspace?: CognitiveWorkspaceSignals;
  readonly configuredModels?: readonly string[];
  readonly stagnationDetected?: boolean;
  readonly preMutationRisk?: "none" | "low" | "medium" | "high" | "critical";
  readonly providerError?: unknown;
  readonly candidateAnswer?: string;
  readonly reasoningEffortSample?: ReasoningEffortDropInput;
  readonly explicitRequest?: boolean;
}

export interface AdvisorEscalationDecision {
  readonly escalate: boolean;
  readonly target: "solo" | "advisor" | "deliberation_panel";
  readonly trigger?:
    | "stagnation"
    | "high_risk_mutation"
    | "provider_refusal"
    | "effort_drop"
    | "evc_complexity"
    | "explicit";
  readonly routingDecision?: CognitiveRoutingDecision;
  readonly models: readonly string[];
  readonly notice?: string;
}

export interface AdvisorSlashCommandResult {
  readonly handled: boolean;
  readonly mode: AdvisorMode;
  readonly models: readonly string[];
  readonly text: string;
  readonly json?: {
    readonly ok: boolean;
    readonly mode: AdvisorMode;
    readonly models: readonly string[];
    readonly panelReady: boolean;
  };
}

export function parseConfiguredAdvisorModels(
  env: Readonly<Record<string, string | undefined>> = process.env,
): readonly string[] {
  const raw = env["OMEGA_ADVISOR_MODELS"] ?? env["OMEGA_TRIBUNAL_MODELS"] ?? "";
  return raw
    .split(/[,\s]+/u)
    .map((m) => m.trim())
    .filter((m) => m.length > 0);
}

export function resolveAdvisorModeFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): AdvisorMode {
  const norm = (env["OMEGA_ADVISOR_MODE"] ?? "").trim().toLowerCase();
  if (norm === "auto" || norm === "panel" || norm === "single" || norm === "off") return norm;
  return "auto";
}

export function evaluateAdvisorEscalation(
  signal: AdvisorEscalationSignal,
  mode: AdvisorMode = "auto",
): AdvisorEscalationDecision {
  const models = signal.configuredModels ?? [];
  const routingDecision =
    signal.prompt !== undefined && signal.prompt.trim().length > 0
      ? routeTaskCognitively({
          prompt: signal.prompt,
          ...(signal.workspace !== undefined ? { workspaceSignals: signal.workspace } : {}),
        })
      : undefined;

  if (mode === "off") {
    return {
      escalate: false,
      target: "solo",
      ...(routingDecision !== undefined ? { routingDecision } : {}),
      models,
    };
  }

  const multiModelReady = shouldAutoEnableDeliberation(
    models.map((model, idx) => ({ id: `m-${idx + 1}`, model })),
  );

  if (mode === "panel" || signal.explicitRequest === true) {
    const target = multiModelReady ? "deliberation_panel" : "advisor";
    return {
      escalate: true,
      target,
      trigger: "explicit",
      ...(routingDecision !== undefined ? { routingDecision } : {}),
      models,
      notice:
        target === "deliberation_panel"
          ? `Escalating to ${models.length}-agent deliberation panel`
          : "Escalating to advisor review",
    };
  }

  let trigger: AdvisorEscalationDecision["trigger"];
  if (signal.stagnationDetected === true) {
    trigger = "stagnation";
  } else if (signal.preMutationRisk === "high" || signal.preMutationRisk === "critical") {
    trigger = "high_risk_mutation";
  } else if (
    (signal.providerError !== undefined && isProviderRefusalError(signal.providerError)) ||
    (signal.candidateAnswer !== undefined && isAbstentionOrRefusalAnswer(signal.candidateAnswer))
  ) {
    trigger = "provider_refusal";
  } else if (
    signal.reasoningEffortSample !== undefined &&
    detectReasoningEffortDrop(signal.reasoningEffortSample).dropped
  ) {
    trigger = "effort_drop";
  } else if (
    routingDecision !== undefined &&
    (routingDecision.tier === "society_deliberation" || routingDecision.tier === "advisor_watch")
  ) {
    trigger = "evc_complexity";
  }

  if (trigger === undefined) {
    return {
      escalate: false,
      target: "solo",
      ...(routingDecision !== undefined ? { routingDecision } : {}),
      models,
    };
  }

  const target = mode === "single" ? "advisor" : multiModelReady ? "deliberation_panel" : "advisor";
  return {
    escalate: true,
    target,
    trigger,
    ...(routingDecision !== undefined ? { routingDecision } : {}),
    models,
    notice:
      target === "deliberation_panel"
        ? `Auto-escalated (${trigger}) -> ${models.length}-agent deliberation panel`
        : `Auto-escalated (${trigger}) -> advisor critique`,
  };
}

export function parseAdvisorSlashCommand(
  line: string,
  currentMode: AdvisorMode = "auto",
  env: Record<string, string | undefined> = process.env,
): AdvisorSlashCommandResult | undefined {
  const trimmed = line.trim();
  if (!/^\/advisor(?:\s|$)/iu.test(trimmed)) return undefined;
  const tokens = trimmed.split(/\s+/u).slice(1);
  const json = tokens.includes("--json");
  const arg = tokens.find((t) => t !== "--json")?.toLowerCase();
  const models = parseConfiguredAdvisorModels(env);
  let nextMode: AdvisorMode = currentMode;

  if (arg === "auto" || arg === "panel" || arg === "single" || arg === "off") {
    nextMode = arg;
    env["OMEGA_ADVISOR_MODE"] = nextMode;
  } else if (arg !== undefined && arg !== "status") {
    const text = "advisor: usage `/advisor [auto|panel|single|off|status] [--json]`";
    return {
      handled: true,
      mode: currentMode,
      models,
      text,
      ...(json
        ? { json: { ok: false, mode: currentMode, models, panelReady: models.length >= 2 } }
        : {}),
    };
  }

  const panelReady = models.length >= 2;
  const text =
    arg === undefined || arg === "status"
      ? `advisor: ${nextMode}${panelReady ? ` (${models.length} models ready)` : ""}`
      : `advisor: mode set to ${nextMode}${panelReady ? ` (${models.length} models ready)` : ""}`;
  return {
    handled: true,
    mode: nextMode,
    models,
    text,
    ...(json ? { json: { ok: true, mode: nextMode, models, panelReady } } : {}),
  };
}

export function formatStatusAdvisorTag(advisor?: {
  readonly mode: AdvisorMode;
  readonly panelSize?: number;
}): string | undefined {
  if (advisor === undefined || advisor.mode === "off") return undefined;
  if (advisor.mode === "panel") {
    return advisor.panelSize !== undefined && advisor.panelSize >= 2
      ? `⚖ panel(${advisor.panelSize})`
      : "⚖ panel";
  }
  if (advisor.mode === "auto") return "🧭 advisor:auto";
  return "🧭 advisor";
}
