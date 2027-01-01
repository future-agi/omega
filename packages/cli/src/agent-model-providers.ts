/**
 * The model providers of a command that runs agents from files (`omega eval`, `omega simulate`, `omega workflow run`, `eval`,
 * `approve` and `resume`), so that an agent that runs with `omega run` runs there too:
 *
 * - `--backend <vendor>` gives every agent that vendor's model, as it does for `omega run`;
 * - `--provider <kind>` keeps its own id, and also answers for an agent whose model is `echo`, the one `omega init` writes;
 * - with neither, a `vendor:model` agent gets that vendor's provider when its key is set, and `echo` stays `echo`.
 */
import { ProviderRegistry, type ModelProvider } from "@omega/core";
import { chatProviderCatalogEntryForBackend } from "./chat/provider-catalog.js";
import { withProviderId } from "./cli-model-providers.js";
import { environmentVariableNameForMessage, maskEchoedSpan } from "./environment-variable-name.js";

export interface AgentModelProviders {
  /** The id the result names as its provider. */
  readonly id: string;
  readonly label?: string;
  readonly provider: ModelProvider;
  readonly registry: ProviderRegistry;
}

export interface AgentModelProvidersInput {
  readonly args: readonly string[];
  /** The parsed specs and workflows whose agents will run. */
  readonly files: readonly unknown[];
  /** The provider `--provider` names, or echo (cli-main.ts `createProvider`). */
  readonly create: () => {
    readonly id: string;
    readonly label?: string;
    readonly provider: ModelProvider;
  };
  /** The provider of a `vendor:model` id whose key is set, else undefined. */
  readonly infer: (model: string) => ModelProvider | undefined;
  /** The command reads `--backend`. */
  readonly backend?: boolean;
  /** Optional public gateway routing options forwarded to `--backend gateway` (e.g. `omega_eval` + flex). */
  readonly gatewayRouting?: OmegaGatewayRoutingOptions;
}

export async function agentModelProviders(
  input: AgentModelProvidersInput,
): Promise<AgentModelProviders> {
  const { args } = input;
  const models = agentModels(input.files);
  const registry = new ProviderRegistry();
  const kind = args.includes("--provider");
  if (input.backend === true && args.includes("--backend") && !kind) {
    const { resolveBackendProvider, unknownBackendError } = await import("./backend-provider.js");
    const resolved = await resolveBackendProvider(
      args,
      process.env,
      input.gatewayRouting !== undefined ? { gatewayRouting: input.gatewayRouting } : {},
    );
    if (!resolved.ok) {
      const noKey = (await import("./run-key-lines.js")).noKeySentence(
        args[args.indexOf("--backend") + 1],
        resolved.message,
      );
      if (resolved.exitCode !== undefined) throw unknownBackendError(resolved.message);
      throw new Error(noKey ?? `Provider unavailable: ${maskEchoedSpan(resolved.message)}`);
    }
    const { provider } = resolved;
    registry.register(provider);
    for (const model of models)
      if (model !== provider.id) registry.register(withProviderId(provider, model).provider);
    return { id: provider.id, provider, registry };
  }
  const setup = input.create();
  registry.register(setup.provider);
  if (kind) {
    if (models.has("echo") && !registry.has("echo"))
      registry.register(withProviderId(setup.provider, "echo").provider);
    return { ...setup, registry };
  }
  const inferred = [...models]
    .filter((model) => model.includes(":") && !registry.has(model))
    .flatMap((model) => input.infer(model) ?? []);
  for (const provider of inferred) registry.register(provider);
  const first = models.has("echo") ? undefined : inferred[0];
  return { ...(first === undefined ? setup : { id: first.id, provider: first }), registry };
}

/** The model of every agent spec written in `files`, also inside a workflow's nodes and its child workflows. */
export function agentModels(files: readonly unknown[]): Set<string> {
  const models = new Set<string>();
  const seen = new Set<object>();
  const visit = (value: unknown): void => {
    if (typeof value !== "object" || value === null || seen.has(value)) return;
    seen.add(value);
    const own = new Map<string, unknown>(Object.entries(value));
    const model = own.get("model");
    if (typeof model === "string" && model !== "" && typeof own.get("instructions") === "string")
      models.add(model);
    for (const child of own.values()) visit(child);
  };
  for (const file of files) visit(file);
  return models;
}

const SDK_ADVICE =
  /(No provider is registered for model '([^'\n]*)')\. Register a provider matching the agent's model id:[^\n]*?no providers are given\./gu;

/**
 * An "Agent contract blocked" message with one next step for each kind of issue a person meets with a spec that was
 * copied or edited: a model without a key, tools nothing declares, a Docker sandbox without an image. The lines that name the
 * issues stay; the advice for programs that build a runtime in code goes. Any other message is returned as it is.
 */
export function blockedAgentText(message: string): string {
  if (!message.startsWith("Agent contract blocked:")) return message;
  const next: string[] = [];
  const text = message.replace(SDK_ADVICE, (_all, lead: string, model: string) => {
    next.push(missingModelStep(model));
    return `${lead}.`;
  });
  if (/^\$\.tools\[\d+\]: No tool is registered for /mu.test(message)) {
    next.push(
      'declare these tools in omega.capabilities.json next to the agent spec, as omega init does, or take them out of "tools" in the spec.',
    );
  }
  if (message.includes("Docker sandbox mode requires an image.")) {
    next.push(
      'add an image to "sandbox" in the agent spec, for example "image": "node:22-bookworm", or set its "mode" to "none" to run without shell commands.',
    );
  }
  return [text, ...new Set(next)]
    .map((line, index) => (index === 0 ? line : `Next: ${line}`))
    .join("\n");
}

/** {@link blockedAgentText} on one line, for a workflow's `Failed node` line. */
export function blockedNodeText(message: string): string {
  return message.startsWith("Agent contract blocked:")
    ? blockedAgentText(message).replace(/\n/gu, " ")
    : message;
}

/** The `--backend` and `--model` of a run that waits for an approval, for the command that goes on with it: without them its next agents would run on their own model. */
export function backendFlagsToRepeat(args: readonly string[]): string {
  if (!args.includes("--backend") || args.includes("--provider")) return "";
  return ["--backend", "--model"]
    .map((flag) => {
      const value = args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
      return value !== undefined && /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/u.test(value)
        ? ` ${flag} ${value}`
        : "";
    })
    .join("");
}

/** A missing workflow or suite file, with the file this folder does have. */
export function missingWorkflowFileText(
  command: string,
  kind: "workflow" | "suite",
  file: string,
  known: boolean,
): string {
  const next =
    kind === "suite"
      ? "Name the file with --suite."
      : known
        ? `This folder has omega.workflow.json: omega workflow ${command} omega.workflow.json`
        : `Name the file: omega workflow ${command} omega.workflow.json. \`omega init\` writes one.`;
  return `omega workflow ${command}: cannot read the ${kind} ${maskEchoedSpan(file)}: no such file. ${next}`;
}

/** A `--input-json` value that is no JSON. Windows PowerShell 5.1 and cmd take the double quotes out of an argument, so the value typed was right. */
export function badInputJsonText(
  error: unknown,
  platform: NodeJS.Platform = process.platform,
): string {
  const reason = error instanceof Error ? error.message : String(error);
  const quotes =
    platform === "win32"
      ? String.raw` Windows takes the double quotes out of it: write \" for each, as in --input-json "{\"key\":\"value\"}" in cmd and --input-json '{\"key\":\"value\"}' in Windows PowerShell.`
      : ` Put it in single quotes: --input-json '{"key":"value"}'.`;
  return `--input-json is not valid JSON: ${reason}.${quotes}`;
}

/** The value of `--input-json`. */
export function parseInputJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(badInputJsonText(error));
  }
}

function missingModelStep(model: string): string {
  const parts = /^([a-z][a-z0-9-]*):([A-Za-z0-9._:/@-]+)$/u.exec(model);
  if (parts === null)
    return `write the model in the agent spec as vendor:model, for example "openai:gpt-5.4-mini", or pass --provider openai --model gpt-5.4-mini.`;
  const key = chatProviderCatalogEntryForBackend(parts[1])?.apiKeyEnv;
  const flags = maskEchoedSpan(`--provider ${parts[1]} --model ${parts[2]}`);
  return key === undefined
    ? `pass ${flags}.`
    : `set ${environmentVariableNameForMessage(key)} and run again, or pass ${flags}.`;
}
import type { OmegaGatewayRoutingOptions } from "@omega/model-provider-adapter";
