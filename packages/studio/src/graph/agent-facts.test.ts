// A workflow's agent nodes can say what they run on (STUDIO-10X §6.5 line 2, G10): each carried agent's model and tool
// names, read from the agent the entry carries; an agent it does not carry is left as declared. (Not wired into the
// projection until the protocol gives the facts a place: see agent-facts.ts.)
import { describe, expect, it } from "vitest";
import type { AgentSpec } from "@omega/core";
import type { StudioGraphNode } from "@omega/studio-protocol";
import { withAgentFacts } from "./agent-facts.js";

const draft = { id: "draft-reply", name: "Draft reply", model: "vertex:gemini-3.5-flash", instructions: "Decide.", tools: [] } as unknown as AgentSpec;
const reply = { id: "write-reply", name: "Write the reply", model: "vertex:gemini-3.5-flash", instructions: "Act.", tools: ["write_file", "issue_refund"] } as unknown as AgentSpec;
const agents = new Map([[draft.id, draft], [reply.id, reply]]);
const node = (id: string, kind: StudioGraphNode["kind"], config: StudioGraphNode["config"]): StudioGraphNode => ({
  id, localId: id, parentId: null, depth: 0, kind, label: null, description: null, config, fingerprint: "sha256:x", subgraph: null
});

describe("agent facts for a workflow's graph", () => {
  it("names each carried agent's model and tools on its node, and leaves the others as declared", () => {
    const nodes = withAgentFacts([
      node("input", "input", null), node("draft", "agent", { agentId: "draft-reply" }), node("reply", "agent", { agentId: "write-reply" }),
      node("other", "agent", { agentId: "not-carried" }), node("lookup", "tool", { tool: "lookup_order" })
    ], agents);
    expect(nodes.map((item) => item.config)).toEqual([
      null,
      { agentId: "draft-reply", model: "vertex:gemini-3.5-flash", tools: [] },
      { agentId: "write-reply", model: "vertex:gemini-3.5-flash", tools: ["write_file", "issue_refund"] },
      { agentId: "not-carried" },
      { tool: "lookup_order" }
    ]);
  });

  it("an agent declared inline gives its own model; a config that already names them is left alone; fingerprints stay", () => {
    const [inline, declared] = withAgentFacts([
      node("a", "agent", { agent: { id: "inline", model: "echo", tools: ["t"] } }), node("b", "agent", { agentId: "draft-reply", model: "declared" })
    ], agents);
    expect(inline!.config).toMatchObject({ model: "echo", tools: ["t"] });
    expect(declared!.config).toEqual({ agentId: "draft-reply", model: "declared" });
    expect([inline!.fingerprint, declared!.fingerprint]).toEqual(["sha256:x", "sha256:x"]);
  });
});
