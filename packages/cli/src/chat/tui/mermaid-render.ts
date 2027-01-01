/**
 * Pure-TypeScript, zero-dependency terminal Mermaid diagram renderer.
 * Supports `flowchart` / `graph` (TD/TB/LR/RL/BT), `sequenceDiagram`, and `stateDiagram` / `stateDiagram-v2`
 * using Menlo/macOS-safe BMP box-drawing and geometric glyphs (`┌┐└┘─│├┤┬┴►◄▼▲●◎`).
 * Returns `null` for unsupported syntax or overly narrow widths so `Markdown.tsx` falls back cleanly
 * to syntax-highlighted source inside `CodeCard`.
 */
import { cellWidth } from "../cell-width.js";

export interface RenderedMermaid {
  readonly kind: string;
  readonly lines: readonly string[];
}

const MIN_DIAGRAM_WIDTH = 24;

function clip(text: string, max: number): string {
  if (max <= 0) return "";
  if (cellWidth(text) <= max) return text;
  if (max === 1) return "…";
  let out = "";
  let w = 0;
  for (const ch of text) {
    const cw = cellWidth(ch);
    if (w + cw > max - 1) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

function center(text: string, width: number): string {
  const shown = clip(text, width);
  const w = cellWidth(shown);
  const pad = Math.max(0, width - w);
  const left = Math.floor(pad / 2);
  return `${" ".repeat(left)}${shown}${" ".repeat(pad - left)}`;
}

function boxLines(label: string, boxWidth: number): readonly [string, string, string] {
  const inner = Math.max(1, boxWidth - 2);
  return [`┌${"─".repeat(inner)}┐`, `│${center(label, inner)}│`, `└${"─".repeat(inner)}┘`];
}

// ── Flowchart / Graph ───────────────────────────────────────────────────────

interface FlowNode {
  readonly id: string;
  label: string;
}

interface FlowEdge {
  readonly from: string;
  readonly to: string;
  readonly label?: string;
}

const NODE_DEF_RE =
  /^([A-Za-z0-9_.-]+)(?:\(\[([^\]]+)\]\)|\(\(([^)]+)\)\)|\[([^\]]+)\]|\(([^)]+)\)|\{([^}]+)\})?$/;

function parseNodeToken(raw: string, nodes: Map<string, FlowNode>): string | null {
  const token = raw.trim();
  if (!token) return null;
  const m = NODE_DEF_RE.exec(token);
  if (!m) return null;
  const id = m[1]!;
  const label = (m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6] ?? "").trim().replace(/^["']|["']$/g, "");
  const existing = nodes.get(id);
  if (!existing) {
    nodes.set(id, { id, label: label || id });
  } else if (label && existing.label === existing.id) {
    existing.label = label;
  }
  return id;
}

function stripMermaidComment(raw: string): string {
  const idx = raw.indexOf("%%");
  return (idx === -1 ? raw : raw.slice(0, idx)).trim();
}

const isWsCode = (code: number): boolean =>
  code === 0x20 || code === 0x09 || code === 0x0d || code === 0x0a;

/**
 * O(n) linear flowchart edge parser replacing the quadratic `EDGE_RE`.
 * Supports `-->|label|`, `-- label -->`, `-.->`, `==>`, `--+>`, and `---`.
 */
function parseFlowEdgeLinear(
  line: string,
): { readonly from: string; readonly to: string; readonly label?: string } | null {
  const n = line.length;
  let i = 1;
  let nextArrowCachePos = -1;
  let nextArrowCacheVal = -1;

  const findNextDashDashGt = (fromIdx: number): number => {
    if (nextArrowCachePos !== -1) {
      if (nextArrowCacheVal === -1) return -1;
      if (nextArrowCacheVal >= fromIdx) return nextArrowCacheVal;
    }
    nextArrowCachePos = fromIdx;
    nextArrowCacheVal = line.indexOf("-->", fromIdx);
    return nextArrowCacheVal;
  };

  while (i < n) {
    const ch = line[i]!;
    // Skip bracketed node labels (`[...]`, `(...)`, `{...}`) in a single forward pass.
    if (ch === "[" || ch === "(" || ch === "{") {
      const closeChar = ch === "[" ? "]" : ch === "(" ? ")" : "}";
      const closeIdx = line.indexOf(closeChar, i + 1);
      if (closeIdx !== -1) {
        i = closeIdx + 1;
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === "-") {
      let j = i;
      while (j < n && line[j] === "-") j += 1;
      const dashes = j - i;

      if (dashes === 1 && line.startsWith("-.->", i)) {
        const left = line.slice(0, i).trim();
        const right = line.slice(i + 4).trim();
        if (left && right) return { from: left, to: right };
        i += 4;
        continue;
      }

      if (dashes >= 2 && j < n && line[j] === ">") {
        const left = line.slice(0, i).trim();
        let after = j + 1;
        while (after < n && isWsCode(line.charCodeAt(after))) after += 1;
        let label: string | undefined;
        if (after < n && line[after] === "|") {
          const endPipe = line.indexOf("|", after + 1);
          if (endPipe > after + 1) {
            label = line.slice(after + 1, endPipe).trim() || undefined;
            after = endPipe + 1;
          }
        }
        const right = line.slice(after).trim();
        if (left && right) {
          return { from: left, to: right, ...(label ? { label } : {}) };
        }
        i = j + 1;
        continue;
      }

      if (dashes === 2 && j < n && isWsCode(line.charCodeAt(j))) {
        const arrowPos = findNextDashDashGt(j + 1);
        if (arrowPos > j + 1) {
          const rawMiddle = line.slice(j, arrowPos);
          const middleTrimmed = rawMiddle.trim();
          const hasTrailingWs = arrowPos > 0 && isWsCode(line.charCodeAt(arrowPos - 1));
          if (
            hasTrailingWs &&
            middleTrimmed.length > 0 &&
            !middleTrimmed.includes("-") &&
            !middleTrimmed.includes(">") &&
            !middleTrimmed.includes("\n")
          ) {
            const left = line.slice(0, i).trim();
            const right = line.slice(arrowPos + 3).trim();
            if (left && right) {
              return { from: left, to: right, label: middleTrimmed };
            }
          }
        }
        i = j;
        continue;
      }

      if (dashes === 3) {
        const left = line.slice(0, i).trim();
        const right = line.slice(j).trim();
        if (left && right) return { from: left, to: right };
      }

      i = j;
      continue;
    }

    if (ch === "=") {
      let j = i;
      while (j < n && line[j] === "=") j += 1;
      if (j - i === 2 && j < n && line[j] === ">") {
        const left = line.slice(0, i).trim();
        const right = line.slice(j + 1).trim();
        if (left && right) return { from: left, to: right };
        i = j + 1;
        continue;
      }
      i = j;
      continue;
    }

    i += 1;
  }

  return null;
}

function renderFlowchart(
  lines: readonly string[],
  dir: string,
  maxWidth: number,
): readonly string[] | null {
  const nodes = new Map<string, FlowNode>();
  const edges: FlowEdge[] = [];

  for (const raw of lines) {
    const line = stripMermaidComment(raw);
    if (!line || /^(?:subgraph|end|classDef|class|style|linkStyle|click)\b/i.test(line)) continue;
    const cleaned = line.endsWith(";") ? line.slice(0, -1).trim() : line;
    const em = parseFlowEdgeLinear(cleaned);
    if (em) {
      const fromId = parseNodeToken(em.from, nodes);
      const toId = parseNodeToken(em.to, nodes);
      if (fromId && toId) {
        edges.push({ from: fromId, to: toId, ...(em.label ? { label: em.label } : {}) });
        continue;
      }
    }
    parseNodeToken(cleaned, nodes);
  }

  if (nodes.size === 0) return null;
  const horizontal = dir === "LR" || dir === "RL";
  const ordered = [...nodes.values()];
  if (dir === "RL" || dir === "BT") ordered.reverse();

  // Horizontal single-row layout when it fits cleanly inside maxWidth.
  if (horizontal && ordered.length <= 5 && edges.length > 0) {
    const boxes = ordered.map((n) => {
      const w = Math.min(22, Math.max(7, cellWidth(n.label) + 4));
      return { node: n, width: w, lines: boxLines(n.label, w) };
    });
    const connectors = boxes.slice(0, -1).map((b, idx) => {
      const next = boxes[idx + 1]!;
      const edge = edges.find(
        (e) =>
          (e.from === b.node.id && e.to === next.node.id) ||
          (e.from === next.node.id && e.to === b.node.id),
      );
      const arrow = dir === "RL" ? "◄──" : "──►";
      if (!edge?.label) return { top: "   ", mid: arrow, bot: "   ", width: 3 };
      const lbl = clip(edge.label, 12);
      const w = Math.max(5, cellWidth(lbl) + 2);
      const midArrow = dir === "RL" ? `◄${"─".repeat(w - 1)}` : `${"─".repeat(w - 1)}►`;
      return { top: center(lbl, w), mid: midArrow, bot: " ".repeat(w), width: w };
    });
    const totalW =
      boxes.reduce((s, b) => s + b.width, 0) + connectors.reduce((s, c) => s + c.width, 0);
    if (totalW <= maxWidth) {
      let row0 = "";
      let row1 = "";
      let row2 = "";
      for (let i = 0; i < boxes.length; i += 1) {
        row0 += boxes[i]!.lines[0];
        row1 += boxes[i]!.lines[1];
        row2 += boxes[i]!.lines[2];
        if (i < connectors.length) {
          row0 += connectors[i]!.top;
          row1 += connectors[i]!.mid;
          row2 += connectors[i]!.bot;
        }
      }
      const out = [row0.trimEnd(), row1.trimEnd(), row2.trimEnd()];
      const extra = edges.filter((e) => {
        const fi = ordered.findIndex((n) => n.id === e.from);
        const ti = ordered.findIndex((n) => n.id === e.to);
        return Math.abs(fi - ti) !== 1;
      });
      if (extra.length > 0) {
        out.push("");
        for (const e of extra) {
          const fromLabel = nodes.get(e.from)?.label ?? e.from;
          const toLabel = nodes.get(e.to)?.label ?? e.to;
          const tag = e.label ? ` ─(${e.label})─► ` : " ──► ";
          out.push(clip(`  ${fromLabel}${tag}${toLabel}`, maxWidth));
        }
      }
      return out;
    }
  }

  // Vertical top-down flow layout (always fits cleanly within maxWidth).
  const boxW = Math.min(maxWidth, Math.max(14, ...ordered.map((n) => cellWidth(n.label) + 4)));
  const centerCol = Math.floor(boxW / 2);
  const pad = " ".repeat(centerCol);
  const out: string[] = [];

  for (let i = 0; i < ordered.length; i += 1) {
    const node = ordered[i]!;
    const [top, mid, bot] = boxLines(node.label, boxW);
    out.push(top, mid, bot);
    if (i < ordered.length - 1) {
      const next = ordered[i + 1]!;
      const direct = edges.find((e) => e.from === node.id && e.to === next.id);
      if (direct?.label) {
        out.push(clip(`${pad}│ ${direct.label}`, maxWidth));
      } else {
        out.push(`${pad}│`);
      }
      out.push(`${pad}▼`);
    }
  }

  const shownDirect = new Set<string>();
  for (let i = 0; i < ordered.length - 1; i += 1) {
    shownDirect.add(`${ordered[i]!.id}->${ordered[i + 1]!.id}`);
  }
  const extraEdges = edges.filter((e) => !shownDirect.has(`${e.from}->${e.to}`));
  if (extraEdges.length > 0) {
    out.push("");
    for (const e of extraEdges) {
      const fromLabel = nodes.get(e.from)?.label ?? e.from;
      const toLabel = nodes.get(e.to)?.label ?? e.to;
      const arrow = e.label ? ` ─(${e.label})─► ` : " ──► ";
      out.push(clip(`${fromLabel}${arrow}${toLabel}`, maxWidth));
    }
  }

  return out;
}

// ── Sequence Diagram ────────────────────────────────────────────────────────

interface SeqMessage {
  readonly from: string;
  readonly to: string;
  readonly label: string;
  readonly dashed: boolean;
}

const SEQ_PARTICIPANT_RE = /^(?:participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$/i;
const SEQ_MSG_RE = /^([A-Za-z0-9_.-]+)\s*(--?>>?|--?>)\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/;

function renderSequence(lines: readonly string[], maxWidth: number): readonly string[] | null {
  const participants = new Map<string, string>();
  const messages: SeqMessage[] = [];

  for (const raw of lines) {
    const line = stripMermaidComment(raw);
    if (!line) continue;
    const pm = SEQ_PARTICIPANT_RE.exec(line);
    if (pm) {
      participants.set(pm[1]!, (pm[2] ?? pm[1]!).trim());
      continue;
    }
    const mm = SEQ_MSG_RE.exec(line);
    if (mm) {
      const from = mm[1]!;
      const to = mm[3]!;
      if (!participants.has(from)) participants.set(from, from);
      if (!participants.has(to)) participants.set(to, to);
      messages.push({
        from,
        to,
        label: mm[4]!.trim(),
        dashed: mm[2]!.startsWith("--"),
      });
    }
  }

  const ids = [...participants.keys()];
  if (ids.length < 2 || messages.length === 0) return null;

  const colW = Math.floor((maxWidth - 2) / ids.length);
  if (colW < 10) return null;

  const boxW = Math.min(
    colW - 2,
    Math.max(8, ...ids.map((id) => cellWidth(participants.get(id)!) + 4)),
  );
  const centers = ids.map((_, idx) => idx * colW + Math.floor(boxW / 2));

  const headerTop = ids
    .map((id) => boxLines(participants.get(id)!, boxW)[0].padEnd(colW))
    .join("")
    .trimEnd();
  const headerMid = ids
    .map((id) => boxLines(participants.get(id)!, boxW)[1].padEnd(colW))
    .join("")
    .trimEnd();
  const headerBot = ids
    .map((id) => boxLines(participants.get(id)!, boxW)[2].padEnd(colW))
    .join("")
    .trimEnd();

  const blankLifeline = (): string[] => {
    const buf = Array.from({ length: centers[centers.length - 1]! + 2 }, () => " ");
    for (const c of centers) buf[c] = "│";
    return buf;
  };

  const out: string[] = [headerTop, headerMid, headerBot];

  for (const msg of messages) {
    const fi = ids.indexOf(msg.from);
    const ti = ids.indexOf(msg.to);
    if (fi === -1 || ti === -1) continue;

    if (fi === ti) {
      const row = blankLifeline();
      const c = centers[fi]!;
      const text = `─► ${clip(msg.label, Math.max(6, maxWidth - c - 4))}`;
      out.push(clip(`${row.slice(0, c + 1).join("")}${text}`, maxWidth));
      continue;
    }

    const leftIdx = Math.min(fi, ti);
    const rightIdx = Math.max(fi, ti);
    const start = centers[leftIdx]!;
    const end = centers[rightIdx]!;
    const span = end - start - 1;

    if (msg.label) {
      const lblRow = blankLifeline();
      const shown = clip(msg.label, Math.max(1, span - 2));
      const padLeft = start + 1 + Math.max(0, Math.floor((span - cellWidth(shown)) / 2));
      const chars = [...shown];
      for (let k = 0; k < chars.length && padLeft + k < end; k += 1) {
        lblRow[padLeft + k] = chars[k]!;
      }
      out.push(lblRow.join("").trimEnd());
    }

    const arrowRow = blankLifeline();
    const fill = msg.dashed ? "-" : "─";
    for (let x = start + 1; x < end; x += 1) arrowRow[x] = fill;
    if (fi < ti) {
      arrowRow[start] = "├";
      arrowRow[end - 1] = "►";
      arrowRow[end] = "┤";
    } else {
      arrowRow[start] = "├";
      arrowRow[start + 1] = "◄";
      arrowRow[end] = "┤";
    }
    out.push(arrowRow.join("").trimEnd());
  }

  out.push(blankLifeline().join("").trimEnd());
  return out.map((line) => clip(line, maxWidth));
}

// ── State Diagram ───────────────────────────────────────────────────────────

const STATE_EDGE_RE = /^(\[\*\]|[A-Za-z0-9_.-]+)\s*-->\s*(\[\*\]|[A-Za-z0-9_.-]+)(?:\s*:\s*(.*))?$/;

function renderStateDiagram(lines: readonly string[], maxWidth: number): readonly string[] | null {
  const edges: { from: string; to: string; label?: string }[] = [];
  const states: string[] = [];
  const pushState = (s: string): void => {
    if (!states.includes(s)) states.push(s);
  };

  for (const raw of lines) {
    const line = stripMermaidComment(raw);
    if (!line) continue;
    const m = STATE_EDGE_RE.exec(line);
    if (m) {
      const from = m[1] === "[*]" ? "● Start" : m[1]!;
      const to = m[2] === "[*]" ? "◎ End" : m[2]!;
      pushState(from);
      pushState(to);
      const label = m[3]?.trim() || undefined;
      edges.push({ from, to, ...(label ? { label } : {}) });
    }
  }
  if (states.length === 0) return null;

  const boxW = Math.min(maxWidth, Math.max(14, ...states.map((s) => cellWidth(s) + 4)));
  const pad = " ".repeat(Math.floor(boxW / 2));
  const out: string[] = [];

  for (let i = 0; i < states.length; i += 1) {
    const s = states[i]!;
    const [top, mid, bot] = boxLines(s, boxW);
    out.push(top, mid, bot);
    if (i < states.length - 1) {
      const next = states[i + 1]!;
      const direct = edges.find((e) => e.from === s && e.to === next);
      out.push(direct?.label ? clip(`${pad}│ ${direct.label}`, maxWidth) : `${pad}│`);
      out.push(`${pad}▼`);
    }
  }

  const shown = new Set(states.slice(0, -1).map((s, idx) => `${s}->${states[idx + 1]!}`));
  const extra = edges.filter((e) => !shown.has(`${e.from}->${e.to}`));
  if (extra.length > 0) {
    out.push("");
    for (const e of extra) {
      const arrow = e.label ? ` ─(${e.label})─► ` : " ──► ";
      out.push(clip(`${e.from}${arrow}${e.to}`, maxWidth));
    }
  }
  return out;
}

/**
 * Render a Mermaid source block into crisp BMP Unicode diagram lines within `maxWidth`,
 * or return `null` when the diagram type is unsupported or cannot fit cleanly.
 */
export function renderMermaidDiagram(
  source: string | readonly string[],
  maxWidth: number,
): RenderedMermaid | null {
  if (maxWidth < MIN_DIAGRAM_WIDTH) return null;
  const rawLines = (typeof source === "string" ? source.split("\n") : source).map((l) =>
    l.trimEnd(),
  );
  const firstIdx = rawLines.findIndex((l) => l.trim().length > 0 && !l.trim().startsWith("%%"));
  if (firstIdx === -1) return null;

  const header = rawLines[firstIdx]!.trim();
  const body = rawLines.slice(firstIdx + 1);

  const flowMatch = /^(?:flowchart|graph)\s+(TD|TB|LR|RL|BT)\b/i.exec(header);
  if (flowMatch) {
    const dir = flowMatch[1]!.toUpperCase();
    const lines = renderFlowchart(body, dir, maxWidth);
    return lines ? { kind: `flowchart ${dir}`, lines } : null;
  }

  if (/^sequenceDiagram\b/i.test(header)) {
    const lines = renderSequence(body, maxWidth);
    return lines ? { kind: "sequence", lines } : null;
  }

  if (/^stateDiagram(?:-v2)?\b/i.test(header)) {
    const lines = renderStateDiagram(body, maxWidth);
    return lines ? { kind: "state", lines } : null;
  }

  return null;
}
