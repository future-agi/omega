// The capabilities an `omega init` project declares beside its JSON entries: one concern. Such a project's
// omega.workflow.json names tools and skills that its omega.capabilities.json declares; `omega run` registers
// them, and so does Studio for a JSON entry, so `omega dev`, `omega serve` and a deployment run the spec the
// same way: each declared skill is real, each declared tool an explicit stub whose every result says
// `stubbed` (see @omega/core project-capabilities.ts), and anything undeclared still blocks the agent
// contract. A JSON entry without the file runs as before; one that does not parse is that entry's load error.
// The JSON agent entry chats on the same declared capabilities: beside `{ runtime }` (what the workflow's bare
// runner uses) the module carries an app factory, reachable only through jsonEntryChatApp, that builds a
// createOmega app over the same tool registry and skills with Studio's hooks (a tool that needs a person asks the
// one using Studio). It is no module export, so the workflow entry keeps its bare-runner path unchanged.

import { existsSync } from "node:fs";
import path from "node:path";
import {
  EchoModelProvider, OmegaRuntime, PROJECT_CAPABILITIES_FILENAME, ProviderRegistry, ToolRegistry,
  createOmega, parseProjectCapabilities, registerProjectCapabilities
} from "@omega/core";
import type { StudioRuntimeHooks } from "../tool-approvals/attempt-scope.js";
import { StudioEntryLoadFailure } from "./kinds/kind.js";
import { jsonReason, relativeTo } from "./manifest.js";
import { modelProviders } from "./model-providers.js";

/** JSON entry modules to the app factory their agent chats on; a module export could never reach it. */
const chatApps = new WeakMap<object, (studio: StudioRuntimeHooks) => unknown>();

/** The module a parsed JSON entry runs with: its declared capabilities and native models, else nothing. */
export function jsonEntryModule(entryFile: string, root: string, spec: unknown): Readonly<Record<string, unknown>> {
  const file = path.join(path.dirname(entryFile), PROJECT_CAPABILITIES_FILENAME);
  if (!existsSync(file)) return {};
  // Stubs name the file relative to the project, so a run's output never carries a host path.
  const declaredIn = relativeTo(root, file);
  let capabilities;
  try { capabilities = parseProjectCapabilities(readProjectJson(file), declaredIn); }
  catch (error) {
    const reason = error instanceof SyntaxError ? `is not valid JSON: ${jsonReason(error)}` : `cannot be used: ${(error as Error).message}`;
    throw new StudioEntryLoadFailure("invalid_entry", `${declaredIn} ${reason}`);
  }
  const registered = registerProjectCapabilities(new ToolRegistry({ validateInput: true }), { file: declaredIn, capabilities });
  const skills = registered.skills === undefined ? {} : { skills: registered.skills };
  // Declared stubs replace companion tools, not native models. Keep echo for default/mixed workflows and
  // share the entry's provider registry with its chat app; provider construction happens after project env loading.
  const providers = new ProviderRegistry().register(new EchoModelProvider());
  for (const provider of modelProviders([spec])) providers.register(provider);
  const entryModule: Readonly<Record<string, unknown>> = { runtime: new OmegaRuntime({ providers, tools: registered.tools, ...skills }) };
  chatApps.set(entryModule, (studio: StudioRuntimeHooks) => createOmega({ providers, tools: registered.tools, ...skills, ...studio }));
  return entryModule;
}

/** The app factory a JSON entry module's agent chats on (Studio's hooks in, a createOmega app out), else undefined. */
export function jsonEntryChatApp(module: object): ((studio: StudioRuntimeHooks) => unknown) | undefined {
  return chatApps.get(module);
}

// Imported last (imports are hoisted) so the cited line numbers above are unchanged.
import { readProjectJson } from "./project-text.js";
