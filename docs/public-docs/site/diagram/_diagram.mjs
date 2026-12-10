/**
 * @module diagram/_diagram
 *
 * One mermaid fence, parsed and drawn: the pieces diagram/mermaid.mjs (the renderer) and
 * scripts/docs/gates/diagram-ids.mjs (the gate) share, so both read a diagram the same way.
 *
 *   parseDiagram(source, info)  ->  { kind, title, description, graph }   (or DiagramError)
 *   drawDiagram(parsed)         ->  the <figure> HTML
 *   diagramLabels(parsed)       ->  every label, with its fence line, for the gate
 */

import { DiagramError, figure } from "./_common.mjs";
import { parseFlowchart } from "./_flowchart-parse.mjs";
import { drawFlowchart } from "./_flowchart-svg.mjs";
import { drawSequence, parseSequence } from "./_sequence.mjs";

const INFO_ATTRIBUTE = /(\w[\w-]*)=(?:"([^"]*)"|'([^']*)'|(\S+))/g;

/** The `title="…"` of a fence info string (`mermaid title="The agent loop"`), or null. */
export function infoTitle(info = "") {
  let title = null;
  for (const match of String(info).matchAll(INFO_ATTRIBUTE)) {
    if (match[1] !== "title") throw new DiagramError(`unknown fence attribute ${match[1]}=: the only one is title="…"`);
    title = (match[2] ?? match[3] ?? match[4]).trim();
  }
  return title;
}

/**
 * @param {string} source  the fence body
 * @param {string} [info]  the fence's whole info string
 */
export function parseDiagram(source, info = "") {
  const lines = String(source)
    .split("\n")
    .map((text, index) => ({ text: text.trim(), line: index + 1 }))
    .filter(({ text }) => text !== "");
  if (lines[0]?.text === "---") throw new DiagramError('front matter is not supported: put the title in the fence, ```mermaid title="…"', lines[0].line);
  const statements = [];
  let header = null;
  let accTitle = null;
  let description = null;
  for (const entry of lines) {
    const { text, line } = entry;
    if (text.startsWith("%%{")) throw new DiagramError("%%{init}%% directives are not supported: the site theme sets the look", line, text);
    if (text.startsWith("%%")) continue;
    if (!header) {
      header = entry;
      continue;
    }
    const accessible = /^(accTitle|accDescr)\s*(:|\{)\s*(.*)$/.exec(text);
    if (accessible) {
      if (accessible[2] === "{") throw new DiagramError(`multi-line ${accessible[1]} { … } is not supported: write ${accessible[1]}: text on one line`, line, text);
      if (accessible[1] === "accTitle") accTitle = accessible[3].trim();
      else description = accessible[3].trim();
      continue;
    }
    if (/^title(\s|:|$)/.test(text)) throw new DiagramError('a title statement is not supported: put it in the fence, ```mermaid title="…"', line, text);
    statements.push(entry);
  }
  if (!header) throw new DiagramError("the diagram is empty");

  const title = infoTitle(info) ?? accTitle;
  if (!title) {
    throw new DiagramError('a diagram needs alt text: write ```mermaid title="What the diagram shows" (or an accTitle: line)', header.line);
  }
  const kind = /^\S+/.exec(header.text)[0];
  if (kind === "flowchart" || kind === "graph") return { kind: "flowchart", title, description, graph: parseFlowchart(header, statements) };
  if (kind === "sequenceDiagram") return { kind: "sequence", title, description, graph: parseSequence(header, statements) };
  throw new DiagramError(`the diagram type ${kind} is not supported: only flowchart and sequenceDiagram are drawn`, header.line, header.text);
}

/** The parsed diagram as a `<figure>` holding an inline SVG. */
export function drawDiagram(parsed) {
  const drawn = parsed.kind === "flowchart" ? drawFlowchart(parsed.graph) : drawSequence(parsed.graph);
  return figure({ ...drawn, title: parsed.title, description: parsed.description });
}

/**
 * Every label in a parsed diagram: node, link, subgraph, participant, message and note
 * text, each `{ lines, line }` (the parsed label and its 1-based line in the fence body).
 */
export function diagramLabels(parsed) {
  const { graph } = parsed;
  if (parsed.kind === "flowchart") {
    return [
      ...[...graph.nodes.values()].map((node) => ({ lines: node.label, line: node.definedAt ?? node.line })),
      ...graph.edges.filter((edge) => edge.label).map((edge) => ({ lines: edge.label, line: edge.line })),
      ...graph.clusters.map((cluster) => ({ lines: cluster.title, line: cluster.line }))
    ];
  }
  return [
    ...graph.participants.map((participant) => ({ lines: participant.label, line: participant.line })),
    ...graph.rows.filter((row) => row.label).map((row) => ({ lines: row.label, line: row.line }))
  ];
}
