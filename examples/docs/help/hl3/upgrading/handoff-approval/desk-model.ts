// A keyless stand-in for the upgrade pair in this directory: triage hands every conversation to
// security with the reserved handoff tool, and security answers with a fixed reply.
import { OMEGA_HANDOFF_TOOL_NAME, type ModelProvider, type ModelRequest } from "@omega/core";

export const SECURITY_REPLY = "Your account is locked. Reset your password from the email we sent.";
export const TRIAGE_REPLY = "Let me pass you to the right team.";

export function deskModel(): ModelProvider & { readonly calls: string[] } {
  const calls: string[] = [];
  return {
    id: "desk-model",
    supports: ["text"],
    calls,
    async generate(request: ModelRequest) {
      calls.push(request.agent.id);
      if (request.agent.id === "security") return { content: SECURITY_REPLY };
      return {
        content: TRIAGE_REPLY,
        toolCalls: [
          {
            id: "h1",
            name: OMEGA_HANDOFF_TOOL_NAME,
            arguments: { agent: "security", reason: "takeover" }
          }
        ]
      };
    }
  };
}
