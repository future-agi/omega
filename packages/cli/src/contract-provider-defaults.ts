/**
 * The provider defaults `omega contract` names for a spec: what the provider for its `vendor:model` (or the
 * provider `--provider` / `--backend` set up) turns on, read with `modelProviderDefaults`, the same reader the
 * `model.requested` trace event's `appliedDefaults` comes from. The provider is only built; nothing is sent.
 */
import {
  createProviderFromModel,
  modelProviderDefaults,
  type AgentSpec,
  type ModelProvider,
  type ModelProviderDefault
} from "@omega/core";

export interface ContractProviderDefaults {
  readonly model: string;
  readonly provider?: string;
  readonly serverTools: readonly string[];
  readonly defaults: readonly ModelProviderDefault[];
  readonly optedOut: readonly string[];
  /** Set when the command set up the provider (`--backend`, `--provider`): each `optOut` names that provider's option. */
  readonly explicit?: true;
}

/**
 * The defaults for `agent`: from `explicit` when the command set up a provider, else from the provider
 * `createProviderFromModel` builds for the spec's `vendor:model` toward the vendor's own API (with no key, and the
 * process's `OMEGA_ANTHROPIC_SERVER_TOOLS`), with no hard spend budget. Undefined for a model that names no vendor, one no provider is built for, or a
 * provider the command set up that does not report its defaults.
 */
export function contractProviderDefaults(
  agent: AgentSpec,
  explicit: ModelProvider | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env
): ContractProviderDefaults | undefined {
  const provider = explicit ?? providerForModel(agent.model, env);
  if (provider === undefined) return undefined;
  const report = modelProviderDefaults(provider, agent);
  // A provider the command set up that does not report its defaults (a wrapper, a custom route) sends what it sends:
  // unknown here. A provider built from the model string with no report turns on none of these defaults.
  if (report === undefined) return explicit !== undefined ? undefined : { model: agent.model, serverTools: [], defaults: [], optedOut: [] };
  return {
    model: agent.model, provider: report.provider, serverTools: report.serverTools, defaults: report.defaults, optedOut: report.optedOut,
    ...(explicit !== undefined ? { explicit: true as const } : {})
  };
}

function providerForModel(model: string, env: Readonly<Record<string, string | undefined>>): ModelProvider | undefined {
  if (!model.includes(":")) return undefined;
  const switchedOff = env.OMEGA_ANTHROPIC_SERVER_TOOLS;
  try {
    return createProviderFromModel(model, { env: switchedOff !== undefined ? { OMEGA_ANTHROPIC_SERVER_TOOLS: switchedOff } : {} });
  } catch {
    return undefined; // an unknown vendor or a malformed spec: the readiness check reports it
  }
}

/** One default as `--json` states it: a structured `value` and `optOut`, and the one-line `text` of the value. */
export interface ContractDefaultJson {
  readonly name: string;
  readonly value: Readonly<Record<string, unknown>>;
  readonly text: string;
  readonly when?: string;
  readonly optOut: { readonly option: string; readonly value: false; readonly env?: string };
  readonly cost: string;
}

const ENV_SWITCH = "OMEGA_ANTHROPIC_SERVER_TOOLS=off";

function structuredValue(entry: ModelProviderDefault): Record<string, unknown> {
  const list = entry.value === "" ? [] : entry.value.split(", ");
  switch (entry.name) {
    case "serverTools": return { tools: list };
    case "promptCacheTtl": return { ttl: entry.value };
    case "contextManagement": return { edits: list };
    case "reasoningSummary": return { mode: entry.value };
    case "serviceTier": return { tier: entry.value };
    default: return { value: entry.value };
  }
}

/** The off switch of `entry`, named the one way the docs name it: `providerDefaults.<name>`, with its environment switch when it has one. */
function switchText(entry: ModelProviderDefault): string {
  return `providerDefaults.${entry.name}: false${entry.optOut.includes(ENV_SWITCH) ? `, or ${ENV_SWITCH}` : ""}`;
}

/** The defaults of `report` for `--json`: each with a structured `value` and `optOut`, and its human `text`. */
export function contractProviderDefaultsJson(report: ContractProviderDefaults): readonly ContractDefaultJson[] {
  return report.defaults.map((entry) => ({
    name: entry.name,
    value: structuredValue(entry),
    text: entry.value,
    ...(entry.when !== undefined ? { when: entry.when } : {}),
    optOut: { option: `providerDefaults.${entry.name}`, value: false as const, ...(entry.optOut.includes(ENV_SWITCH) ? { env: ENV_SWITCH } : {}) },
    cost: entry.cost
  }));
}

/** The warning `omega contract --backend <vendor>` prints, and `--json` carries in `warnings`, when no key for the vendor is set. */
export interface MissingKeyWarning {
  readonly code: "missing_api_key";
  readonly vendor: string;
  readonly env: string;
  readonly message: string;
}

/** `env` names the key variable, or the variables any one of which holds the key; `env` in the warning is the first. */
export function missingKeyWarning(vendor: string, env: string | readonly string[]): MissingKeyWarning {
  const names = typeof env === "string" ? [env] : env;
  return { code: "missing_api_key", vendor, env: names[0] ?? "", message: `No API key for ${vendor}: a run would stop here. Set ${names.join(" or ")} to run.` };
}

const LABELS: Readonly<Record<string, string>> = {
  serverTools: "Server tools",
  promptCacheTtl: "Prompt-cache TTL",
  contextManagement: "Context management",
  reasoningSummary: "Reasoning summary",
  serviceTier: "Service tier"
};

/** The text lines: one per default with its cost and its off switch, or `Provider defaults: none`. */
export function formatContractProviderDefaults(report: ContractProviderDefaults): string {
  const lines = report.defaults.length === 0
    ? ["Provider defaults: none"]
    : [`Provider defaults for ${report.model}:`, ...report.defaults.map((entry) => {
        const value = `${entry.value}${entry.when !== undefined ? `, when ${entry.when}` : ""}`;
        // The cost is the billed-defaults table's text, from @omega/core's report.
        return `- ${LABELS[entry.name] ?? entry.name}: ${value || "on"}.${entry.cost !== "" ? ` ${entry.cost}.` : ""} Turn off: ${switchText(entry)}`;
      })];
  if (report.optedOut.length > 0) lines.push(`Turned off: ${report.optedOut.join(", ")}`);
  // The provider `--backend` builds takes no provider options from the command line: say which switch the command has.
  if (report.explicit === true && report.defaults.length > 0) {
    lines.push(report.defaults.some((entry) => entry.optOut.includes(ENV_SWITCH))
      ? `The providerDefaults.* switches are options of createProviderFromModel in code; from the command line, ${ENV_SWITCH} turns off the server tools, and the other defaults have no switch.`
      : "The providerDefaults.* switches are options of createProviderFromModel in code; the command line has no switch for these defaults.");
  }
  return `${lines.join("\n")}\n`;
}

/**
 * The provider `omega contract --backend <vendor>` reads the defaults from when no key for the vendor is set: the one
 * `createProviderFromModel` builds for `<vendor>:<model>` with no key, the same reader the spec-model route uses. `refusal`
 * is the message `--backend` resolution gave; only "No <vendor> credential found" qualifies, so every other refusal
 * (an unknown vendor, a bad option, an unreadable store) keeps its exit code and message. Undefined for those, and for a
 * vendor `createProviderFromModel` has no route for.
 */
export function keylessBackendProvider(
  vendor: string | undefined,
  model: string | undefined,
  refusal: string,
  keyEnv: string | readonly string[] | undefined,
  defaultModel: string | undefined
): { readonly provider: ModelProvider; readonly modelId: string; readonly warning: MissingKeyWarning } | undefined {
  if (vendor === undefined || keyEnv === undefined || !refusal.toLowerCase().startsWith(`no ${vendor.toLowerCase()} credential found`)) return undefined;
  const modelId = model ?? defaultModel;
  if (modelId === undefined) return undefined;
  try {
    return { provider: createProviderFromModel(`${vendor}:${modelId}`, { env: {} }), modelId, warning: missingKeyWarning(vendor, keyEnv) };
  } catch {
    return undefined;
  }
}
