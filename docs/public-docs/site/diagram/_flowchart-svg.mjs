/**
 * @module diagram/_flowchart-svg
 *
 * A parsed flowchart drawn as SVG: node sizes from their measured labels, the layout
 * (_flowchart-layout.mjs, _flowchart-place.mjs), then subgraph boxes, links, nodes and link
 * labels, in that order, so labels sit on top of the lines they name. Every colour is a
 * class the diagram stylesheet (_common.mjs) resolves against the site theme.
 */

import { arrowhead, escapeHtml, num } from "./_common.mjs";
import { rankAndOrder } from "./_flowchart-layout.mjs";
import { place } from "./_flowchart-place.mjs";
import { lineWidth, measure, svgText, wrapLines } from "./_text.mjs";

const FONT = 14;
const SMALL = 12;
const NODE_WRAP = 200;
const LABEL_WRAP = 150;
const LIP = 7; // half-height of a cylinder's ellipse

/** Size a node from its label: `{ lines, width, height }`. */
function sizeNode(node) {
  const lines = wrapLines(node.label, FONT, NODE_WRAP);
  const text = measure(lines, FONT);
  if (node.shape === "diamond") {
    const half = text.height / 2 + 18;
    const wide = text.width / 2 / (1 - text.height / 2 / half) + 8;
    return { lines, width: 2 * wide, height: 2 * half };
  }
  const width = Math.max(text.width + 28, 56);
  return { lines, width, height: text.height + 18 + (node.shape === "cylinder" ? 2 * LIP : 0) };
}

function sizeLabel(label) {
  if (!label) return null;
  const lines = wrapLines(label, SMALL, LABEL_WRAP);
  const text = measure(lines, SMALL);
  return { lines, width: text.width + 10, height: text.height + 4 };
}

/**
 * Sizes and layout for a parsed flowchart, before drawing: `{ layout, links, loops, clusters }`.
 * `layout` is _flowchart-place.mjs's result (screen coordinates). Exported for the tests.
 */
export function layoutFlowchart(graph) {
  const nodes = [...graph.nodes.values()].map((node) => ({ ...node, ...sizeNode(node) }));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const links = graph.edges.filter((edge) => edge.from !== edge.to).map((edge) => ({ edge, label: sizeLabel(edge.label) }));
  const loops = graph.edges.filter((edge) => edge.from === edge.to).map((edge) => ({ edge, node: byId.get(edge.from), label: sizeLabel(edge.label) }));
  const clusters = graph.clusters.map((cluster) => ({ ...cluster, titleWidth: Math.max(0, ...cluster.title.map((line) => lineWidth(line, SMALL))) }));

  const { layers, chains, spans } = rankAndOrder(
    nodes,
    links.map(({ edge }) => ({ from: edge.from, to: edge.to })),
    clusters.map((cluster) => cluster.id)
  );
  const layout = place({ direction: graph.direction, layers, chains, spans, clusters, links, loops });
  return { layout, links, loops, clusters };
}

/**
 * @param {{ direction: "TD"|"LR", nodes: Map<string, object>, edges: object[], clusters: object[] }} graph
 * @returns {{ width: number, height: number, body: string }}
 */
export function drawFlowchart(graph) {
  const { layout, links, loops, clusters } = layoutFlowchart(graph);
  const parts = [];
  layout.boxes.forEach((box, index) => {
    parts.push(
      `<g class="dg-g"><rect x="${num(box.x)}" y="${num(box.y)}" width="${num(box.width)}" height="${num(box.height)}" rx="6"/>` +
        svgText(clusters[index].title, { x: box.x + 10, y: box.y + 13, size: SMALL, anchor: "start" }) +
        `</g>`
    );
  });
  const drawRoute = (route, style) => {
    const [first] = route.segments[0];
    const d = `M${num(first.x)} ${num(first.y)}` + route.segments.map(([, c1, c2, end]) => `C${pt(c1)} ${pt(c2)} ${pt(end)}`).join("");
    const thick = style === "thick";
    parts.push(`<path class="dg-e ${style}" d="${d}"/>` + arrowhead(route.arrow.x, route.arrow.y, route.arrow.dx, route.arrow.dy, thick ? 10 : 8, thick ? 5.5 : 4.5));
  };
  layout.routes.forEach((route) => drawRoute(route, links[route.index].edge.style));
  layout.loops.forEach((route, index) => drawRoute(route, loops[index].edge.style));
  for (const placed of layout.nodes) parts.push(drawNode(placed.node, placed.x, placed.y));
  const drawLabel = (route, size) => {
    if (!route.label) return;
    const { x, y } = route.label;
    parts.push(
      `<g class="dg-l"><rect x="${num(x - size.width / 2)}" y="${num(y - size.height / 2)}" width="${num(size.width)}" height="${num(size.height)}" rx="3"/>` +
        svgText(size.lines, { x, y, size: SMALL }) +
        `</g>`
    );
  };
  layout.routes.forEach((route) => drawLabel(route, links[route.index].label));
  layout.loops.forEach((route, index) => drawLabel(route, loops[index].label));

  return { width: layout.width, height: layout.height, body: parts.join("") };
}

function pt(point) {
  return `${num(point.x)} ${num(point.y)}`;
}

function drawNode(node, x, y) {
  const w = node.width;
  const h = node.height;
  const left = x - w / 2;
  const top = y - h / 2;
  let shape;
  let textY = y;
  if (node.shape === "diamond") {
    shape = `<polygon class="dg-n" points="${pt({ x, y: top })} ${pt({ x: x + w / 2, y })} ${pt({ x, y: top + h })} ${pt({ x: left, y })}"/>`;
  } else if (node.shape === "cylinder") {
    const rx = num(w / 2);
    const upper = `${num(left)} ${num(top + LIP)}`;
    const body =
      `M${upper}A${rx} ${LIP} 0 0 1 ${num(left + w)} ${num(top + LIP)}V${num(top + h - LIP)}` +
      `A${rx} ${LIP} 0 0 1 ${num(left)} ${num(top + h - LIP)}Z`;
    shape = `<path class="dg-n" d="${body}"/><path class="dg-n dg-lip" d="M${upper}A${rx} ${LIP} 0 0 0 ${num(left + w)} ${num(top + LIP)}"/>`;
    textY = y + LIP / 2;
  } else {
    const radius = node.shape === "round" ? Math.min(h / 2, 16) : 3;
    shape = `<rect class="dg-n" x="${num(left)}" y="${num(top)}" width="${num(w)}" height="${num(h)}" rx="${num(radius)}"/>`;
  }
  const classes = ["dg-node", ...node.classes].map(escapeHtml).join(" ");
  return `<g class="${classes}">${shape}${svgText(node.lines, { x, y: textY, size: FONT })}</g>`;
}
