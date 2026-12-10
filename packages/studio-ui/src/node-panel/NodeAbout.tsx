// A node as declared (UX spec §3.2 "About"): its kind, label and description, where the graph starts and
// ends, what its config says (the agent, the tool and arguments, retries), what a nested graph holds, and
// the validator's issues. Only what the declaration states; nothing is inferred.

import type { ReactElement, ReactNode } from "react";
import type { StudioGraphDocument, StudioGraphNode } from "@omega/studio-protocol/client";
import { Icon } from "../icons/icons.js";
import { SafeText } from "../render/SafeText.js";
import { declaredAttempts } from "./node-record.js";
import { STUDIO_NODE_ABOUT_SECTIONS } from "../app/registry.js";

const KIND_WORD: Readonly<Record<string, string>> = {
  input: "Input", agent: "Agent", tool: "Tool call", decision: "Decision", wait: "Wait for input", approval: "Approval",
  output: "Output", workflow: "Nested workflow", map: "Map over a list"
};

/** Config keys shown in their own rows; the rest are listed as declared. */
const NAMED: ReadonlySet<string> = new Set(["agentId", "model", "tools", "tool", "arguments", "retry", "maxAttempts", "retries"]);

export function NodeAbout({ node, graph, plain = false }: {
  readonly node: StudioGraphNode; readonly graph: StudioGraphDocument;
  /** Plain words only (the step view): no Config dump of the declaration's other keys. */
  readonly plain?: boolean;
}): ReactElement {
  const config = node.config ?? {};
  const issues = graph.issues.filter((issue) => issue.nodeId === node.id);
  const attempts = declaredAttempts(node);
  const rest = Object.entries(config).filter(([key]) => !NAMED.has(key));
  const role = [graph.entryNodeIds.includes(node.id) ? "Starts the workflow" : "", graph.outputNodeId === node.id ? "Gives the workflow's output" : ""]
    .filter((part) => part !== "");
  return (
    <div className="about" data-testid="node-about">
      <dl className="facts">
        <Fact term="Kind" testId="about-kind">{KIND_WORD[node.kind] ?? node.kind}</Fact>
        {node.label !== null && <Fact term="Label">{node.label}</Fact>}
        {node.description !== null && <Fact term="Description">{node.description}</Fact>}
        {node.parentId !== null && <Fact term="Inside">{node.parentId}</Fact>}
        {role.length > 0 && <Fact term="Role">{role.join(" · ")}</Fact>}
        {typeof config.agentId === "string" && <Fact term="Agent">{config.agentId}</Fact>}
        {node.kind === "agent" && typeof config.model === "string" && <Fact term="Model" testId="about-model">{config.model}</Fact>}
        {node.kind === "agent" && Array.isArray(config.tools) && (
          <Fact term="Tools" testId="about-tools">{config.tools.length === 0 ? "None" : config.tools.map(String).join(", ")}</Fact>
        )}
        {typeof config.tool === "string" && <Fact term="Tool" testId="about-tool">{config.tool}</Fact>}
        {attempts > 1 && <Fact term="Retries" testId="about-retries">{`Up to ${attempts} attempts`}</Fact>}
        {node.subgraph !== null && (
          <Fact term="Holds">
            {`${node.subgraph.name} · ${node.subgraph.nodeCount} ${node.subgraph.nodeCount === 1 ? "node" : "nodes"}`}
            {node.subgraph.mode === "map" ? " · once per item" : ""}
          </Fact>
        )}
      </dl>
      {config.arguments !== undefined && <Section title="Arguments"><SafeText value={config.arguments} /></Section>}
      {!plain && rest.length > 0 && <Section title="Config"><SafeText value={Object.fromEntries(rest)} /></Section>}
      {issues.length > 0 && (
        <Section title="Issues">
          <ul className="about-issues">
            {issues.map((issue) => (
              <li key={`${issue.code}:${issue.path}`} className="about-issue"><Icon name="warning" size={14} /> {issue.message}</li>
            ))}
          </ul>
        </Section>
      )}
      {STUDIO_NODE_ABOUT_SECTIONS.map(({ id, Section: Added }) => <Added key={id} node={node} graph={graph} />)}
    </div>
  );
}

function Fact({ term, testId, children }: { readonly term: string; readonly testId?: string; readonly children: ReactNode }): ReactElement {
  return <div className="fact" data-testid={testId}><dt>{term}</dt><dd>{children}</dd></div>;
}

function Section({ title, children }: { readonly title: string; readonly children: ReactNode }): ReactElement {
  return <section className="about-section"><h3 className="section-title">{title}</h3>{children}</section>;
}
