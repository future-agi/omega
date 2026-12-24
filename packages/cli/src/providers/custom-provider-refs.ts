/**
 * `omega provider check`, `capabilities` and `catalog` for the providers a person added (models.json, and
 * providers.json). The model registry of `@omega/core` holds the built-in providers only, so a reference to a custom
 * one is answered here, in the forms the chat takes: `<provider>/<model>` and `<provider>:<model>`.
 */
import {
  MODEL_CAPABILITY_KEYS,
  type ModelCapability,
  type ModelCapabilityKey,
  type ModelRegistry,
} from "@omega/core";
import { customProvidersPath } from "../chat/custom-providers/path.js";
import type { CustomProviderDef } from "../chat/custom-providers/types.js";
import { loadCustomProviders } from "../chat/custom-providers/with-overlay.js";
import {
  connectedAddress,
  findOverlayModel,
  loadModelRegistry,
} from "../connect/model-registry-overlay.js";
import { currentRegistryFileProblem } from "../connect/model-registry-problem.js";
import {
  overlayBackendUnavailable,
  overlayModelRoute,
  overlayProviderKey,
} from "../connect/model-registry-providers.js";
import { maskEchoedSpan } from "../environment-variable-name.js";
import { askCustomProvider, type ModelRegistryCommandIo } from "../models-registry-command.js";

export interface CustomProviderRefIo extends ModelRegistryCommandIo {
  readonly registry: ModelRegistry;
}

const REF_COMMANDS = new Map([
  ["check", "check"],
  ["capabilities", "capabilities"],
  ["caps", "capabilities"],
]);

const custom = (env: NodeJS.ProcessEnv, id: string): CustomProviderDef | undefined =>
  loadCustomProviders(env).find((def) => def.id.toLowerCase() === id.toLowerCase());

/**
 * The exit code of `check`, `capabilities` or `catalog` when the argument names a provider the person added, or one
 * that a models.json lists and that cannot be used; undefined when the command goes on as for a built-in provider.
 */
export async function customProviderRefCommand(
  args: readonly string[],
  io: CustomProviderRefIo,
): Promise<number | undefined> {
  const sub = args[0] === "catalog" ? "catalog" : REF_COMMANDS.get(args[0] ?? "");
  const raw = args.slice(1).find((arg) => !arg.startsWith("-"));
  if (sub === undefined || raw === undefined || args.includes("--help") || args.includes("-h"))
    return undefined;
  const env = io.env ?? process.env;
  const write = (line: string): unknown => (io.stdout ?? process.stdout).write(`${line}\n`);
  const warn = (line: string): 1 => {
    (io.stderr ?? io.stdout ?? process.stderr).write(`${line}\n`);
    return 1;
  };
  const at = sub === "catalog" ? -1 : raw.search(/[/:]/);
  const name = (at < 0 ? raw : raw.slice(0, at)).trim();
  const modelId = at < 0 ? "" : raw.slice(at + 1).trim();
  if (io.registry.providerId(name.toLowerCase()) !== undefined) return undefined;
  const def = custom(env, name);
  if (def === undefined) {
    const problem = notInUse(name, env);
    if (sub === "catalog") {
      // Exit 0 with an empty list, as before: a script may read it so. The reason goes to standard error.
      if (args.includes("--json")) write("[]");
      const line =
        problem ??
        `No provider "${maskEchoedSpan(name)}". omega provider catalog lists the built-in ones, and omega provider list the ones you added.`;
      (io.stderr ?? process.stderr).write(`${maskEchoedSpan(line)}\n`);
      return 0;
    }
    return problem !== undefined ? warn(maskEchoedSpan(problem)) : undefined;
  }
  if (sub === "catalog") {
    if (args.includes("--json")) write(JSON.stringify([customCatalogEntry(def)], null, 2));
    else customCatalogLines(def).forEach(write);
    return 0;
  }
  if (modelId === "")
    return warn(
      `"${maskEchoedSpan(raw)}" names a provider but no model. Add one, for example: omega provider ${sub} ${def.id}/${def.defaultModel ?? "<model>"}`,
    );
  if (sub === "check")
    return await check(def, modelId, args.includes("--live"), { ...io, env }, write, warn);
  capabilities(def, modelId, env, args.includes("--json"), write);
  return 0;
}

/** Why a provider that a models.json lists cannot be used; undefined when none lists the name. */
function notInUse(name: string, env: NodeJS.ProcessEnv): string | undefined {
  const reason = overlayBackendUnavailable(name, env);
  return reason !== undefined ? `${reason}.` : currentRegistryFileProblem(name, { env });
}

/** `is not one of the 3 models listed for acme`, or undefined when it is listed. */
function unlisted(def: CustomProviderDef, modelId: string): string | undefined {
  if (def.models.includes(modelId)) return undefined;
  const count = def.models.length;
  const refresh =
    def.source === "models.json"
      ? ` omega provider discover ${def.id} reads its server's list again.`
      : "";
  return `"${maskEchoedSpan(modelId)}" is not one of the ${count} model${count === 1 ? "" : "s"} listed for ${def.id}; it is sent as written.${refresh}`;
}

const urlOf = (def: CustomProviderDef): string | undefined =>
  def.source === "models.json" && def.baseUrl !== undefined
    ? connectedAddress(def.baseUrl)
    : undefined;

async function check(
  def: CustomProviderDef,
  modelId: string,
  live: boolean,
  io: CustomProviderRefIo & { readonly env: NodeJS.ProcessEnv },
  write: (line: string) => unknown,
  warn: (line: string) => 1,
): Promise<number> {
  const { env } = io;
  const stored = def.keyless === true || def.credentialRef !== undefined;
  const key = stored
    ? await overlayProviderKey(def, env, io.store)
    : env[def.apiKeyEnv]?.trim()
      ? { ok: true as const }
      : { ok: false as const, reason: `No key for ${def.id}: $${def.apiKeyEnv} is not set.` };
  if (!key.ok) return warn(maskEchoedSpan(`no_credential: ${key.reason}`));
  const credential =
    def.keyless === true
      ? "credential=keyless"
      : def.credentialRef !== undefined
        ? `credential=account  account=${def.credentialRef}`
        : `credential=env (${def.apiKeyEnv})`;
  const url = urlOf(def);
  const name = `${def.id}/${modelId}${url !== undefined ? `  url=${url}` : ""}  ${credential}`;
  const say = (line: string): unknown => write(maskEchoedSpan(line));
  const note = unlisted(def, modelId);
  if (!live) {
    const offer = url !== undefined ? "; add --live to check it" : "";
    say(
      def.keyless === true
        ? `ok  ${name}`
        : `key found  ${name}  (not checked with ${def.id}${offer})`,
    );
    if (note !== undefined) write(note);
    return 0;
  }
  if (url === undefined)
    return warn(
      `--live does not check a provider from ${customProvidersPath(env)}. Nothing was sent; without --live, check says where the key comes from.`,
    );
  const answer = await askCustomProvider(def.id, io);
  if (!answer.ok) {
    say(`${answer.refused ? "refused" : "not checked"}  ${name}`);
    say(answer.reason);
    return 1;
  }
  const count = answer.modelIds.length;
  say(
    `active  ${name}  (${def.id} answered GET ${answer.url} with ${count} model${count === 1 ? "" : "s"})`,
  );
  if (!answer.modelIds.includes(modelId))
    write(`Its server does not list "${maskEchoedSpan(modelId)}", so a run on it may be refused.`);
  return 0;
}

/** What models.json states about a model, in the keys a built-in route uses. */
function statedCapabilities(def: CustomProviderDef, modelId: string, env: NodeJS.ProcessEnv) {
  const registry = loadModelRegistry({ env });
  const entry =
    def.source === "models.json" ? findOverlayModel(modelId, def.id, registry) : undefined;
  const stated = new Map<ModelCapabilityKey, ModelCapability>();
  const state = (key: ModelCapabilityKey, value: boolean | undefined, note?: string): void => {
    if (value !== undefined)
      stated.set(key, {
        value: value ? "yes" : "no",
        source: "user",
        ...(note !== undefined ? { note } : {}),
      });
  };
  const caps = entry?.capabilities;
  const reasoning = caps?.reasoning;
  state("toolCalling", caps?.tools);
  state("visionInput", caps?.vision);
  state("reasoning", reasoning === undefined ? undefined : reasoning !== false);
  if (Array.isArray(reasoning)) state("reasoningEffort", true, reasoning.join(", "));
  const limits = overlayModelRoute(def.id, modelId, registry)?.limits ?? {};
  return { entry, stated, limits: def.source === "models.json" ? limits : {} };
}

function capabilities(
  def: CustomProviderDef,
  modelId: string,
  env: NodeJS.ProcessEnv,
  json: boolean,
  write: (line: string) => unknown,
): void {
  const { entry, stated, limits } = statedCapabilities(def, modelId, env);
  const listed = def.models.includes(modelId);
  const url = urlOf(def);
  if (json) {
    const unknown: ModelCapability = { value: "unknown", source: "user" };
    const price = entry?.pricing;
    write(
      JSON.stringify(
        {
          ref: { providerId: def.id, modelId },
          custom: true,
          ...(url !== undefined ? { baseUrl: url } : {}),
          modelKnown: listed,
          limits,
          ...(price !== undefined
            ? { price: { inputPerMillionUsd: price.input, outputPerMillionUsd: price.output } }
            : {}),
          capabilities: Object.fromEntries(
            MODEL_CAPABILITY_KEYS.map((key) => [key, stated.get(key) ?? unknown]),
          ),
        },
        null,
        2,
      ),
    );
    return;
  }
  write(
    maskEchoedSpan(
      `${def.id}/${modelId}${url !== undefined ? `   url=${url}` : ""}   listed=${listed ? "yes" : "no"}`,
    ),
  );
  write("");
  for (const [key, { value, source, note }] of stated)
    write(
      `  ${key.padEnd(22)} ${value.padEnd(8)} ${source.padEnd(10)}${note !== undefined ? `  — ${note}` : ""}`,
    );
  const rest =
    stated.size > 0 ? "Every other capability is unknown" : "Every capability is unknown";
  write(
    def.source === "models.json"
      ? `  ${rest}: models.json does not state it. Set what you know: omega models ${entry !== undefined ? "edit" : "add"} ${maskEchoedSpan(modelId)} --provider ${def.id} --tools --vision --reasoning low,high`
      : `  ${rest}: ${customProvidersPath(env)} states none.`,
  );
  write("");
  write(
    `  limits: context=${limits.contextTokens?.value ?? "unknown"}  output=${limits.outputTokens?.value ?? "unknown"}`,
  );
}

function customCatalogEntry(def: CustomProviderDef): Record<string, unknown> {
  const url = urlOf(def);
  return {
    id: def.id,
    label: def.label,
    aliases: [],
    keyless: def.keyless === true,
    custom: true,
    ...(url !== undefined ? { baseUrl: url } : {}),
    ...(def.defaultModel !== undefined ? { defaultModel: def.defaultModel } : {}),
    endpoints: [],
    models: def.models,
  };
}

function customCatalogLines(def: CustomProviderDef): string[] {
  const key =
    def.keyless === true
      ? "keyless"
      : def.credentialRef !== undefined
        ? `key=account ${def.credentialRef}`
        : `key=env (${def.apiKeyEnv})`;
  const shown = def.models.slice(0, 6).join(", ");
  const more = def.models.length > 6 ? `, … (${def.models.length})` : "";
  const url = urlOf(def);
  return [
    `${def.id}  ${def.label}  (custom)`,
    `    ${url !== undefined ? `${url}  ` : ""}${key}  default=${def.defaultModel ?? "-"}`,
    `        models: ${shown}${more}`,
  ];
}

/** The lines of the added providers in use, after the built-in ones of the whole `omega provider catalog`. */
export function addedProviderCatalogLines(env: NodeJS.ProcessEnv): readonly string[] {
  return loadCustomProviders(env).flatMap(customCatalogLines);
}
