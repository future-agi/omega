// Entry kind `agent`, chat-capable: an agent (from agent()) or an AgentSpec. Its declaration is the agent
// kind's own (the agent, its tool declarations, its output schema); beside it the entry carries the graph a
// chat turn runs on (input -> the agent -> output), so its runs, streams, cancel and Continue are Studio's
// ordinary run machinery, in process or in the worker. With an `app` export (createOmega) in the same module
// the entry can chat: each turn runs through app.runWorkflow (chat-app.ts). Without one it is shown, not run. An
// `omega init` JSON agent beside omega.capabilities.json chats on the app its declared capabilities build
// (project/init-capabilities.ts), so the project's own template is never "can't run here".

import { agentStep, defineWorkflow, type AgentSpec, type OmegaAgentLike, type OmegaApp, type OmegaWorkflow } from "@omega/core";
import { jsonEntryChatApp } from "../project/init-capabilities.js";
import { agentEntryKind } from "../project/kinds/agent.js";
import { isRecord, StudioEntryLoadFailure, type StudioEntryKind, type StudioEntryKindContext } from "../project/kinds/kind.js";
import { selectApp } from "../project/kinds/workflow.js"; import { reasonOf } from "../project/module-errors.js";
import type { StudioEntryBody } from "../project/types.js";
import { studioChatApp } from "./chat-app.js";

/** The node ids the chat graph uses around the agent; an agent with one of these ids takes the node id `agent`. */
const RESERVED_NODE_IDS: ReadonlySet<string> = new Set(["input", "final"]);

export const chatAgentEntryKind: StudioEntryKind = {
  kind: agentEntryKind.kind,
  matches: agentEntryKind.matches,
  load: loadChatAgentEntry
};

export function loadChatAgentEntry(value: unknown, context: StudioEntryKindContext): StudioEntryBody {
  const declared = agentEntryKind.load(value, context);
  const spec = declared.agent!;
  let definition: OmegaWorkflow;
  try { definition = chatWorkflow(spec, isRecord(value) && isRecord(value.spec) ? value as unknown as OmegaAgentLike : spec); }
  catch (error) {
    const { said, hint } = reasonOf(error, context.baseDir); throw new StudioEntryLoadFailure("invalid_entry", `${context.where} cannot be chatted with: ${said}`, hint);
  }
  const app = selectApp(context.module.app ?? jsonEntryChatApp(context.module), context.where, context.baseDir);
  if (app === undefined) return { ...declared, workflow: definition.workflow };
  if (!isOmegaApp(app)) {
    throw new StudioEntryLoadFailure("invalid_entry",
      `Agent module export \`app\` must be an OmegaApp (createOmega) to chat with the agent (${context.where}).`);
  }
  const workflow = definition.workflow;
  return { ...declared, workflow, fixture: { workflow, definition, app: studioChatApp(app, spec.id) } };
}

/**
 * The graph one chat turn runs on: input -> the agent -> output. The agent step carries the module's own agent
 * object, so app.runWorkflow registers and scopes its tools and attaches its guardrails as for any workflow.
 */
export function chatWorkflow(spec: AgentSpec, agent: OmegaAgentLike): OmegaWorkflow {
  const nodeId = RESERVED_NODE_IDS.has(spec.id) ? "agent" : spec.id;
  const tools = Array.isArray(spec.tools) ? spec.tools : [];
  return defineWorkflow({
    id: spec.id,
    name: spec.name,
    ...(spec.description === undefined ? {} : { description: spec.description }),
    steps: [agentStep(nodeId, agent, { label: spec.name, config: { model: spec.model, tools: [...tools] } })]
  });
}

function isOmegaApp(app: unknown): app is OmegaApp {
  return isRecord(app) && isRecord(app.runtime) && typeof (app.runtime as Record<string, unknown>).run === "function";
}
