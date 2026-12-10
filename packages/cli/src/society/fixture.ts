/**
 * A recorded `SocietyEvent` log (Phase 0.2) — a 2-team run. Used by BOTH the reducer tests and (later) the
 * UI tests, so the two sides are provably driven from the same contract with no engine present.
 */
import type { SocietyEvent } from "./contract.js";

export const SAMPLE_SOCIETY_RUN: readonly SocietyEvent[] = [
  { kind: "plan", nodeId: "root", title: "research the X market and draft a brief" },
  { kind: "plan", nodeId: "research", parentId: "root", title: "research team" },
  { kind: "agent.start", nodeId: "research", agentId: "web-scout", label: "web-scout", task: "scan sources" },
  { kind: "agent.start", nodeId: "research", agentId: "doc-reader", label: "doc-reader", task: "read docs" },
  { kind: "tool", nodeId: "research", agentId: "web-scout", name: "web_search", state: "running" },
  { kind: "tool", nodeId: "research", agentId: "web-scout", name: "web_search", state: "ok" },
  { kind: "agent.delta", nodeId: "research", agentId: "web-scout", text: "scanning 9 sources" },
  { kind: "agent.end", nodeId: "research", agentId: "doc-reader", ok: true, summary: "read 4 docs" },
  { kind: "agent.end", nodeId: "research", agentId: "web-scout", ok: true, summary: "found 9 sources" },
  { kind: "rollup", nodeId: "research", summary: "research complete" },
  { kind: "plan", nodeId: "synthesis", parentId: "root", title: "synthesis team" },
  { kind: "agent.start", nodeId: "synthesis", agentId: "writer", label: "writer", task: "draft the brief" },
  { kind: "agent.end", nodeId: "synthesis", agentId: "writer", ok: true, summary: "drafted brief" },
  { kind: "rollup", nodeId: "synthesis", summary: "synthesis complete" },
  { kind: "rollup", nodeId: "root", summary: "brief assembled" },
  { kind: "final", text: "Here is the X market brief: …" },
];
