/**
 * @module diagram/_flowchart-parse
 *
 * The flowchart subset of mermaid, parsed into nodes, links and subgraphs. Everything
 * outside the subset throws a DiagramError naming the construct and what to write
 * instead; nothing is silently dropped. The subset is documented in diagram/mermaid.mjs.
 */

import { DiagramError } from "./_common.mjs";
import { parseLabel } from "./_text.mjs";

/** The only class names `classDef`, `class` and `:::` accept. The site theme colours them. */
export const THEME_CLASSES = ["accent", "muted", "ok", "warn"];

const SHAPES = [
  { open: "[(", close: ")]", shape: "cylinder" },
  { open: "[", close: "]", shape: "rect" },
  { open: "(", close: ")", shape: "round" },
  { open: "{", close: "}", shape: "diamond" }
];
// Checked before SHAPES, longest first, so `((` is not read as `(` plus text.
const UNSUPPORTED_SHAPES = [
  ["(((", "double circle"],
  ["((", "circle"],
  ["([", "stadium"],
  ["[[", "subroutine"],
  ["[/", "parallelogram or trapezoid"],
  ["[\\", "parallelogram or trapezoid"],
  ["{{", "hexagon"],
  [">", "asymmetric"]
];
const LINKS = new Map([
  ["-->", "solid"],
  ["-.->", "dotted"],
  ["==>", "thick"]
]);
const ID = /^[A-Za-z_][A-Za-z0-9_]*/;
const SUPPORTED_SHAPES = "A[text], A(text), A{text}, A[(text)]";
const UNSUPPORTED_KEYWORDS = {
  style: "style: colour nodes with a theme class instead (classDef/class with accent, muted, ok or warn)",
  linkStyle: "linkStyle is not supported: links take the theme's colours",
  click: "click is not supported: put links in the page text",
  callback: "callback is not supported",
  direction: "direction inside a subgraph is not supported: a subgraph follows the diagram's direction"
};

/**
 * @param {Array<{ text: string, line: number }>} statements  the lines after the header
 * @param {{ text: string, line: number }} header  the `flowchart TD` line
 * @returns {{ kind: "flowchart", direction: "TD" | "LR", nodes: Map<string, object>,
 *   edges: object[], clusters: object[] }}
 */
export function parseFlowchart(header, statements) {
  const match = /^(?:flowchart|graph)(?:\s+(\w+))?\s*;?$/.exec(header.text);
  const written = match?.[1] ?? "TD";
  if (!match || !["TD", "TB", "LR"].includes(written)) {
    throw new DiagramError(`unsupported flowchart direction "${written}": use TD (or TB) or LR`, header.line, header.text);
  }
  const graph = { kind: "flowchart", direction: written === "LR" ? "LR" : "TD", nodes: new Map(), edges: [], clusters: [] };
  const classUses = [];
  let cluster = null;

  for (const { text, line } of statements) {
    const fail = (message) => {
      throw new DiagramError(message, line, text);
    };
    const statement = text.replace(/;\s*$/, "").trim();
    const keyword = /^[A-Za-z]+/.exec(statement)?.[0] ?? "";

    if (keyword === "subgraph") {
      if (cluster) fail("a subgraph inside a subgraph is not supported: one level only");
      cluster = { ...subgraphHeader(statement.slice(8).trim(), fail), members: [], line };
      if (graph.clusters.some((other) => other.id === cluster.id)) fail(`subgraph ${cluster.id} is defined twice`);
      graph.clusters.push(cluster);
    } else if (statement === "end") {
      if (!cluster) fail("end without a subgraph");
      if (cluster.members.length === 0) fail(`subgraph ${cluster.id} is empty`);
      cluster = null;
    } else if (keyword === "classDef") {
      const parts = /^classDef\s+([\w,-]+)\s+\S.*$/.exec(statement);
      if (!parts) fail("classDef needs a class name and styles: classDef accent fill:#eaf0fd");
      for (const name of parts[1].split(",")) themeClass(name, fail);
    } else if (keyword === "class") {
      const parts = /^class\s+([\w,]+)\s+([\w-]+)$/.exec(statement);
      if (!parts) fail("class needs node ids and a class name: class A,B accent");
      themeClass(parts[2], fail);
      for (const id of parts[1].split(",")) classUses.push({ id, name: parts[2], line, text });
    } else if (Object.hasOwn(UNSUPPORTED_KEYWORDS, keyword) && /^\w+\s+\w/.test(statement)) {
      fail(UNSUPPORTED_KEYWORDS[keyword]);
    } else {
      parseStatement(statement, line, text, graph, cluster);
    }
  }
  if (cluster) throw new DiagramError(`subgraph ${cluster.id} has no end`, cluster.line);
  if (graph.nodes.size === 0) throw new DiagramError("a flowchart needs at least one node", header.line, header.text);

  for (const use of classUses) {
    const node = graph.nodes.get(use.id);
    if (!node) throw new DiagramError(`class names node ${use.id}, which no statement defines`, use.line, use.text);
    if (!node.classes.includes(use.name)) node.classes.push(use.name);
  }
  for (const subgraph of graph.clusters) {
    const node = graph.nodes.get(subgraph.id);
    if (node) {
      throw new DiagramError(`${subgraph.id} is a subgraph: links to or from a subgraph are not supported, link its nodes instead`, node.line);
    }
  }
  return graph;
}

function themeClass(name, fail) {
  if (!THEME_CLASSES.includes(name)) {
    fail(`class ${name} is not a theme class: use one of ${THEME_CLASSES.join(", ")} (the site theme sets their colours)`);
  }
  return name;
}

function subgraphHeader(rest, fail) {
  if (rest === "") fail("subgraph needs an id or a title: subgraph API [\"The API\"]");
  const bracketed = /^([A-Za-z_]\w*)\s*\[(.*)\]$/.exec(rest);
  if (bracketed) return { id: bracketed[1], title: parseLabel(unquote(bracketed[2]), 0) };
  const title = unquote(rest);
  return { id: title, title: parseLabel(title, 0) };
}

function unquote(text) {
  const trimmed = text.trim();
  return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed;
}

/** A node statement or a chain of links: `A[x] --> B -.->|label| C:::accent`. */
function parseStatement(statement, line, text, graph, cluster) {
  const fail = (message) => {
    throw new DiagramError(message, line, text);
  };
  let at = 0;
  const skip = () => {
    while (statement[at] === " " || statement[at] === "\t") at += 1;
  };

  function readNode() {
    skip();
    const id = ID.exec(statement.slice(at))?.[0];
    if (!id) fail(`expected a node id at "${statement.slice(at, at + 20)}" (ids are letters, digits and _)`);
    at += id.length;
    const rest = statement.slice(at);
    for (const [open, name] of UNSUPPORTED_SHAPES) {
      if (rest.startsWith(open)) fail(`the ${name} shape ${id}${open}…  is not supported: use ${SUPPORTED_SHAPES}`);
    }
    const ref = { id, shape: null, raw: null, classes: [] };
    const shape = SHAPES.find((candidate) => rest.startsWith(candidate.open));
    if (shape) {
      at += shape.open.length;
      let raw;
      if (statement[at] === '"') {
        const close = statement.indexOf('"', at + 1);
        if (close < 0) fail(`node ${id} has an unclosed " in its text`);
        raw = statement.slice(at + 1, close);
        at = close + 1;
        if (!statement.startsWith(shape.close, at)) fail(`node ${id}: expected ${shape.close} after the quoted text`);
      } else {
        const close = statement.indexOf(shape.close, at);
        if (close < 0) fail(`node ${id} has no closing ${shape.close}`);
        raw = statement.slice(at, close);
        if (/["[\](){}]/.test(raw)) fail(`node ${id}: put text with quotes or brackets in quotes: ${id}${shape.open}"…"${shape.close}`);
        at = close;
      }
      at += shape.close.length;
      Object.assign(ref, { shape: shape.shape, raw });
    }
    const classes = /^:::([A-Za-z_][\w-]*)/.exec(statement.slice(at));
    if (classes) {
      ref.classes.push(themeClass(classes[1], fail));
      at += classes[0].length;
    }
    return useNode(ref);
  }

  function useNode(ref) {
    let node = graph.nodes.get(ref.id);
    if (!node) {
      node = { id: ref.id, shape: "rect", raw: null, label: parseLabel(ref.id, line), classes: [], cluster: null, line, index: graph.nodes.size };
      graph.nodes.set(ref.id, node);
    }
    if (ref.shape) {
      if (node.raw !== null && (node.raw !== ref.raw || node.shape !== ref.shape)) {
        fail(`node ${ref.id} is defined twice with different text or shape (first on line ${node.definedAt})`);
      }
      Object.assign(node, { shape: ref.shape, raw: ref.raw, label: parseLabel(ref.raw, line), definedAt: line });
    }
    for (const name of ref.classes) if (!node.classes.includes(name)) node.classes.push(name);
    if (cluster) {
      if (node.cluster && node.cluster !== cluster.id) fail(`node ${ref.id} is in two subgraphs (${node.cluster} and ${cluster.id})`);
      if (!node.cluster) cluster.members.push(ref.id);
      node.cluster = cluster.id;
    }
    return node;
  }

  function readLink() {
    skip();
    const rest = statement.slice(at);
    if (rest.startsWith("&")) fail("& (several nodes in one statement) is not supported: write one link per line");
    const op = /^<?[-=.~]+[>xo]?/.exec(rest)?.[0];
    if (!op) fail(`expected a link (-->, -.->, ==>) at "${rest.slice(0, 20)}"`);
    if (!LINKS.has(op)) fail(unsupportedLink(op));
    at += op.length;
    skip();
    let label = null;
    if (statement[at] === "|") {
      const close = statement.indexOf("|", at + 1);
      if (close < 0) fail("a link label has no closing |");
      label = parseLabel(unquote(statement.slice(at + 1, close)), line);
      at = close + 1;
    }
    return { style: LINKS.get(op), label };
  }

  let from = readNode();
  skip();
  while (at < statement.length) {
    const link = readLink();
    const to = readNode();
    graph.edges.push({ from: from.id, to: to.id, style: link.style, label: link.label, line, index: graph.edges.length });
    from = to;
    skip();
  }
}

function unsupportedLink(op) {
  if (op.startsWith("<")) return `two-way links (${op}) are not supported: draw two links`;
  if (/[xo]$/.test(op)) return `the ${op.endsWith("x") ? "cross" : "circle"} arrowhead (${op}) is not supported: use -->, -.-> or ==>`;
  if (op.includes("~")) return `invisible links (${op}) are not supported`;
  if (!op.endsWith(">")) {
    return /^(--|==|-\.)$/.test(op)
      ? `a label between dashes (A ${op} text …) is not supported: write A -->|text| B`
      : `links without an arrowhead (${op}) are not supported: use -->, -.-> or ==>`;
  }
  return `the link ${op} is not supported: use -->, -.-> or ==> (the layout picks the length)`;
}
