/**
 * @module diagram/_sequence
 *
 * The sequence-diagram subset of mermaid: participants, messages and notes, parsed and
 * drawn. Anything else (loops, alt/opt blocks, activations, autonumber, actors, boxes)
 * throws a DiagramError naming the construct. The subset is documented in
 * diagram/mermaid.mjs.
 *
 * Layout: participants sit in columns in the order they are declared (or first used),
 * pushed apart until every message label, self-message and note fits; each message or
 * note is one row, top to bottom, in source order.
 */

import { arrowhead, DiagramError, num } from "./_common.mjs";
import { measure, parseLabel, svgText, wrapLines } from "./_text.mjs";

const FONT = 14;
const TEXT = 13;
const ID = "[A-Za-z_][A-Za-z0-9_]*";
const MESSAGE = new RegExp(`^(${ID})\\s*(-->>|->>|-->|->)\\s*(${ID})\\s*:(.*)$`);
const NOTE = new RegExp(`^note\\s+(left of|right of|over)\\s+(${ID})(?:\\s*,\\s*(${ID}))?\\s*:(.*)$`, "i");
const PARTICIPANT = new RegExp(`^participant\\s+(${ID})(?:\\s+as\\s+(.+))?$`);
const UNSUPPORTED = [
  "loop", "alt", "else", "opt", "par", "and", "critical", "option", "break", "rect", "end", "autonumber",
  "activate", "deactivate", "box", "create", "destroy", "link", "links", "properties", "details", "actor"
];
const SUPPORTED = "participant A as Label, A->>B: text, A-->>B: text, A->B: text, A-->B: text, Note over|left of|right of A: text";

/**
 * @returns {{ kind: "sequence", participants: object[], rows: object[] }}
 */
export function parseSequence(header, statements) {
  if (header.text !== "sequenceDiagram") throw new DiagramError("expected sequenceDiagram alone on its line", header.line, header.text);
  const graph = { kind: "sequence", participants: [], rows: [] };
  const byId = new Map();
  const use = (id, line) => {
    if (!byId.has(id)) {
      const participant = { id, label: parseLabel(id, line), line, index: byId.size };
      byId.set(id, participant);
      graph.participants.push(participant);
    }
    return byId.get(id).index;
  };

  for (const { text, line } of statements) {
    const fail = (message) => {
      throw new DiagramError(message, line, text);
    };
    const statement = text.replace(/;\s*$/, "");
    const declared = PARTICIPANT.exec(statement);
    const message = MESSAGE.exec(statement);
    const note = NOTE.exec(statement);
    const keyword = /^[A-Za-z]+/.exec(statement)?.[0] ?? "";
    if (declared) {
      if (byId.has(declared[1])) fail(`participant ${declared[1]} is declared after it is used, or twice: declare each participant once, first`);
      use(declared[1], line);
      if (declared[2]) byId.get(declared[1]).label = parseLabel(declared[2].trim(), line);
    } else if (message) {
      const [, from, arrow, to, rest] = message;
      graph.rows.push({
        type: "message",
        from: use(from, line),
        to: use(to, line),
        style: arrow.startsWith("--") ? "dotted" : "solid",
        head: arrow.endsWith(">>"),
        label: rest.trim() === "" ? null : parseLabel(rest.trim(), line),
        line
      });
    } else if (note) {
      const [, where, first, second, rest] = note;
      const placement = where.toLowerCase().split(" ")[0];
      if (second && placement !== "over") fail(`a note ${where.toLowerCase()} names one participant: Note ${where} ${first}: text`);
      graph.rows.push({ type: "note", placement, a: use(first, line), b: second ? use(second, line) : null, label: parseLabel(rest.trim(), line), line });
    } else if (UNSUPPORTED.includes(keyword)) {
      fail(`${keyword} is not supported in sequence diagrams: supported are ${SUPPORTED}`);
    } else if (new RegExp(`^${ID}\\s*(--?[x)]|<<--?>>)`).test(statement)) {
      fail(`this arrow is not supported: use ->>, -->>, -> or -->`);
    } else if (new RegExp(`^${ID}\\s*--?>>?\\s*[+-]`).test(statement)) {
      fail("activation (+/- after the arrow) is not supported");
    } else {
      fail(`cannot read this line: expected ${SUPPORTED}`);
    }
  }
  if (graph.participants.length === 0) throw new DiagramError("a sequence diagram needs at least one participant", header.line, header.text);
  return graph;
}

/** @returns {{ width: number, height: number, body: string }} */
export function drawSequence(graph) {
  const boxes = graph.participants.map((participant) => {
    const lines = wrapLines(participant.label, FONT, 160);
    const text = measure(lines, FONT);
    return { lines, width: Math.max(text.width + 24, 72), height: text.height + 16 };
  });
  const x = [];
  boxes.forEach((box, i) => x.push(i === 0 ? box.width / 2 : x[i - 1] + boxes[i - 1].width / 2 + 40 + box.width / 2));
  const widen = (from, by) => {
    if (by <= 0) return;
    for (let i = from; i < x.length; i += 1) x[i] += by;
  };
  const rows = graph.rows.map((row) => {
    const lines = row.label ? wrapLines(row.label, TEXT, row.type === "note" ? 180 : 220) : [];
    return { ...row, lines, text: measure(lines, TEXT) };
  });

  // Columns: push participants apart until every row fits.
  for (const row of rows) {
    const w = row.text.width;
    if (row.type === "message" && row.from !== row.to) {
      const [lo, hi] = [Math.min(row.from, row.to), Math.max(row.from, row.to)];
      widen(hi, w + 30 - (x[hi] - x[lo]));
    } else if (row.type === "message") {
      if (row.from + 1 < x.length) widen(row.from + 1, 46 + w + 12 - (x[row.from + 1] - x[row.from]));
    } else if (row.placement === "right" && row.a + 1 < x.length) {
      widen(row.a + 1, w + 24 + 20 - (x[row.a + 1] - x[row.a]));
    } else if (row.placement === "left" && row.a > 0) {
      widen(row.a, w + 24 + 20 - (x[row.a] - x[row.a - 1]));
    } else if (row.placement === "over" && row.b === null) {
      if (row.a > 0) widen(row.a, (w + 24) / 2 + 12 - (x[row.a] - x[row.a - 1]));
      if (row.a + 1 < x.length) widen(row.a + 1, (w + 24) / 2 + 12 - (x[row.a + 1] - x[row.a]));
    } else if (row.placement === "over") {
      const [lo, hi] = [Math.min(row.a, row.b), Math.max(row.a, row.b)];
      widen(hi, w + 24 - 40 - (x[hi] - x[lo]));
    }
  }

  // Rows, top to bottom.
  const top = Math.max(...boxes.map((box) => box.height));
  let y = top + 18;
  const parts = [];
  const extents = boxes.map((box, i) => [x[i] - box.width / 2, x[i] + box.width / 2]);
  for (const row of rows) {
    const h = row.text.height;
    if (row.type === "note") {
      const width = row.text.width + 24;
      const height = h + 12;
      let left;
      let span = width;
      if (row.placement === "right") left = x[row.a] + 10;
      else if (row.placement === "left") left = x[row.a] - 10 - width;
      else if (row.b === null) left = x[row.a] - width / 2;
      else {
        const [lo, hi] = [Math.min(x[row.a], x[row.b]), Math.max(x[row.a], x[row.b])];
        span = Math.max(width, hi - lo + 40);
        left = (lo + hi) / 2 - span / 2;
      }
      extents.push([left, left + span]);
      parts.push(
        `<g class="dg-m"><rect class="dg-note" x="${num(left)}" y="${num(y)}" width="${num(span)}" height="${num(height)}" rx="3"/>` +
          svgText(row.lines, { x: left + span / 2, y: y + height / 2, size: TEXT }) +
          `</g>`
      );
      y += height + 14;
      continue;
    }
    const from = x[row.from];
    const to = x[row.to];
    const style = `dg-e ${row.style}`;
    if (row.from === row.to) {
      const loop = Math.max(24, h);
      const d = `M${num(from)} ${num(y)}H${num(from + 36)}V${num(y + loop)}H${num(from + (row.head ? 8 : 0))}`;
      parts.push(`<path class="${style}" d="${d}"/>` + (row.head ? arrowhead(from, y + loop, -1, 0) : ""));
      if (row.label) parts.push(`<g class="dg-m">${svgText(row.lines, { x: from + 44, y: y + loop / 2, size: TEXT, anchor: "start" })}</g>`);
      extents.push([from, from + 44 + row.text.width]);
      y += loop + 20;
      continue;
    }
    const line = y + h + 6;
    const sign = Math.sign(to - from);
    if (row.label) parts.push(`<g class="dg-m">${svgText(row.lines, { x: (from + to) / 2, y: y + h / 2, size: TEXT })}</g>`);
    parts.push(`<path class="${style}" d="M${num(from)} ${num(line)}H${num(to - (row.head ? sign * 8 : 0))}"/>` + (row.head ? arrowhead(to, line, sign, 0) : ""));
    y = line + 18;
  }

  const bottom = y + 4;
  const lifelines = x.map((cx) => `<path class="dg-life" d="M${num(cx)} ${num(top)}V${num(bottom)}"/>`);
  const heads = boxes.map(
    (box, i) =>
      `<g class="dg-node"><rect class="dg-n" x="${num(x[i] - box.width / 2)}" y="${num(top - box.height)}" width="${num(box.width)}" height="${num(box.height)}" rx="3"/>` +
      svgText(box.lines, { x: x[i], y: top - box.height / 2, size: FONT }) +
      `</g>`
  );
  const left = Math.min(...extents.map(([low]) => low));
  const right = Math.max(...extents.map(([, high]) => high));
  const margin = 10;
  const shift = margin - left;
  return {
    width: right - left + 2 * margin,
    height: bottom + 2 * margin,
    body: `<g transform="translate(${num(shift)} ${margin})">${lifelines.join("")}${heads.join("")}${parts.join("")}</g>`
  };
}

