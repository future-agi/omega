// Entry kind `agent`: an agent (from agent()) or an AgentSpec. Studio projects it and its tools; this server
// does not run agent entries (they run as a conversation, not a graph).

import { parseAgentSpec, type JsonObject } from "@omega/core";
import { toolDeclaration } from "../types.js"; import { reasonOf } from "../module-errors.js";
import { isRecord, isWorkflowGraph, StudioEntryLoadFailure, type StudioEntryKind } from "./kind.js";

function isAgentLike(value: unknown): boolean {
  if (!isRecord(value) || isWorkflowGraph(value)) return false;
  const spec = isRecord(value.spec) ? value.spec : value;
  return typeof spec.id === "string" && typeof spec.name === "string" && typeof spec.model === "string" && typeof spec.instructions === "string";
}

export const agentEntryKind: StudioEntryKind = {
  kind: "agent",
  matches: isAgentLike,
  load(value, context) {
    const omegaAgent = isRecord(value) && isRecord(value.spec) ? value : undefined;
    let agent;
    try { agent = parseAgentSpec(omegaAgent?.spec ?? value, context.baseDir !== undefined ? { baseDir: context.baseDir } : undefined); }
    catch (error) {
      const { said, hint } = reasonOf(error, context.baseDir); throw new StudioEntryLoadFailure("invalid_entry", `${context.where} is not a valid agent: ${said}`, hint);
    }
    const tools = Array.isArray(omegaAgent?.tools) ? (omegaAgent.tools as Parameters<typeof toolDeclaration>[0][]).map(toolDeclaration) : [];
    const output = isRecord(omegaAgent?.output) && isRecord(omegaAgent.output.schema) ? omegaAgent.output.schema as JsonObject : undefined;
    return { agent, agents: [agent], tools, ...(output === undefined ? {} : { outputSchema: output }) };
  }
};
