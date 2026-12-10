/**
 * @module diagram/_flowchart-place
 *
 * Layered layout, part two: coordinates. It works in two abstract axes, `along` (the rank
 * axis: down for TD, right for LR) and `across` (the order axis), and maps to x/y last,
 * so TD and LR share every line.
 *
 *   - Across: each layer is placed by isotonic regression (pool adjacent violators): the
 *     positions closest to the nodes' desired positions (the mean of their neighbours)
 *     that keep the layer's order and spacing. Sweeps alternate down and up.
 *   - Subgraph boxes: in every rank a box spans, whatever sits beside the subgraph's block
 *     is pushed clear of the box. Pushes only ever move things right, and move a subgraph
 *     with everything right of it, so they never create a new overlap.
 *   - Along: each rank is as deep as its deepest node, plus room for link labels and
 *     subgraph padding and titles in the gaps.
 *   - Links leave a node from its far side and enter the next at its near side, spread
 *     across the side when several share it, and run through their dummy nodes as smooth
 *     curves that are tangent to the rank axis at every point.
 */

const NODE_SEP = 28;
const DUMMY_SEP = 12;
const RANK_SEP = 44;
const PAD = 14;
const TITLE = 22;
const BOX_GAP = 12;
const MARGIN = 10;
const ARROW = 8;
const LOOP = 34;

/**
 * @param {object} input
 * @param {"TD"|"LR"} input.direction
 * @param {object[][]} input.layers  from rankAndOrder; real nodes carry `node.width/height`
 * @param {object[]} input.chains  from rankAndOrder, one per entry of `links`
 * @param {Map<string, {min: number, max: number}>} input.spans
 * @param {Array<{ id: string, titleWidth: number }>} input.clusters
 * @param {Array<{ label: { width: number, height: number } | null }>} input.links  non-self links
 * @param {Array<{ node: object, label: { width: number, height: number } | null }>} input.loops
 */
export function place({ direction, layers, chains, spans, clusters, links, loops }) {
  const td = direction === "TD";
  const across = (n) => (n.node ? (td ? n.node.width : n.node.height) : 0);
  const along = (n) => (n.node ? (td ? n.node.height : n.node.width) : 0);
  const labelAcross = (size) => (size ? (td ? size.width : size.height) : 0);
  const labelAlong = (size) => (size ? (td ? size.height : size.width) : 0);
  const titleAlong = td ? TITLE : 0;
  const titleAcross = td ? 0 : TITLE;
  const titleOf = new Map(clusters.map((cluster) => [cluster.id, cluster.titleWidth + 2 * PAD]));

  const loopRoom = new Map();
  for (const loop of loops) {
    const room = LOOP + 8 + labelAcross(loop.label);
    loopRoom.set(loop.node, Math.max(loopRoom.get(loop.node) ?? 0, room));
  }
  const right = (n) => across(n) / 2 + (n.node ? loopRoom.get(n.node) ?? 0 : 0);
  const members = new Map(clusters.map((cluster) => [cluster.id, []]));
  for (const layer of layers) for (const n of layer) if (n.cluster) members.get(n.cluster).push(n);

  // ---- across ------------------------------------------------------------------------
  const sep = (a, b) => {
    const small = (n) => n.dummy || n.hold;
    let gap = small(a) && small(b) ? DUMMY_SEP : small(a) || small(b) ? (NODE_SEP + DUMMY_SEP) / 2 : NODE_SEP;
    if (a.cluster !== b.cluster) gap += (a.cluster ? PAD : 0) + (b.cluster ? PAD + titleAcross : 0) + (a.cluster && b.cluster ? BOX_GAP : 0);
    return right(a) + gap + across(b) / 2;
  };
  const weight = (n) => (n.hold ? 0.05 : n.dummy ? 0.6 : 1);
  const placeLayer = (layer, desired) => {
    const offsets = [0];
    for (let i = 1; i < layer.length; i += 1) offsets.push(offsets[i - 1] + sep(layer[i - 1], layer[i]));
    const blocks = [];
    layer.forEach((n, i) => {
      blocks.push({ total: (desired(n) - offsets[i]) * weight(n), weight: weight(n), count: 1 });
      while (blocks.length > 1) {
        const [a, b] = blocks.slice(-2);
        if (a.total / a.weight <= b.total / b.weight) break;
        Object.assign(a, { total: a.total + b.total, weight: a.weight + b.weight, count: a.count + b.count });
        blocks.pop();
      }
    });
    let i = 0;
    for (const block of blocks) for (let k = 0; k < block.count; k += 1, i += 1) layer[i].x = block.total / block.weight + offsets[i];
  };
  // A link inside one subgraph pulls three times as hard, so a subgraph's chain stays straight.
  const mean = (of, list, fallback) => {
    let total = 0;
    let count = 0;
    for (const n of list) {
      const pull = of.cluster && of.cluster === n.cluster ? 3 : 1;
      total += n.x * pull;
      count += pull;
    }
    return count === 0 ? fallback : total / count;
  };
  for (const layer of layers) {
    for (const n of layer) n.x = 0;
    placeLayer(layer, () => 0);
  }

  const box = (id) => {
    const inside = members.get(id).filter((n) => !n.hold);
    let low = Math.min(...inside.map((n) => n.x - across(n) / 2)) - PAD - titleAcross;
    let high = Math.max(...inside.map((n) => n.x + right(n))) + PAD;
    const short = td ? titleOf.get(id) - (high - low) : 0;
    if (short > 0) [low, high] = [low - short / 2, high + short / 2];
    return { low, high };
  };
  const closure = (seed) => {
    const set = new Set();
    const stack = [seed];
    while (stack.length > 0) {
      const n = stack.pop();
      if (set.has(n)) continue;
      set.add(n);
      stack.push(...layers[n.rank].slice(n.pos + 1));
      if (n.cluster) stack.push(...members.get(n.cluster));
    }
    return set;
  };
  const clearBoxes = () => {
    for (let pass = 0; pass < 60; pass += 1) {
      let moved = false;
      for (const cluster of clusters) {
        const span = spans.get(cluster.id);
        for (let at = span.min; at <= span.max && !moved; at += 1) {
          const layer = layers[at];
          const block = layer.filter((n) => n.cluster === cluster.id);
          const own = box(cluster.id);
          const before = layer[block[0].pos - 1];
          const after = layer[block[block.length - 1].pos + 1];
          const edgeRight = (n) => (n.cluster ? box(n.cluster).high + BOX_GAP : n.x + right(n) + BOX_GAP);
          const edgeLeft = (n) => (n.cluster ? box(n.cluster).low - BOX_GAP : n.x - across(n) / 2 - BOX_GAP);
          const push = (seed, by) => {
            for (const n of closure(seed)) n.x += by;
            moved = true;
          };
          if (before && edgeRight(before) - own.low > 0.05) push(block[0], edgeRight(before) - own.low);
          else if (after && own.high - edgeLeft(after) > 0.05) push(after, own.high - edgeLeft(after));
        }
      }
      if (!moved) return;
    }
  };
  for (let round = 0; round < 3; round += 1) {
    for (let sweep = 0; sweep < 6; sweep += 1) {
      const down = sweep % 2 === 0;
      const order = down ? layers : [...layers].reverse();
      for (const layer of order) {
        placeLayer(layer, (n) => mean(n, sweep >= 4 ? [...n.preds, ...n.succs] : down ? n.preds : n.succs, n.x));
      }
    }
    clearBoxes();
  }

  // ---- along -------------------------------------------------------------------------
  const depth = layers.map((layer) => Math.max(0, ...layer.map(along)));
  const labelGap = layers.map(() => 0);
  chains.forEach((chain, index) => {
    const size = links[index].label;
    if (!size) return;
    const at = chain.path[Math.floor((chain.path.length - 2) / 2)].rank;
    labelGap[at] = Math.max(labelGap[at], labelAlong(size) + 10);
  });
  const spanList = [...spans.values()];
  const gaps = layers.map(
    (_, at) =>
      RANK_SEP +
      labelGap[at] +
      (spanList.some((span) => span.max === at) ? PAD : 0) +
      (spanList.some((span) => span.min === at + 1) ? PAD + titleAlong : 0)
  );
  const top = spanList.some((span) => span.min === 0) ? PAD + titleAlong : 0;
  const rankPos = () => {
    const pos = [top + depth[0] / 2];
    for (let at = 1; at < layers.length; at += 1) pos.push(pos[at - 1] + depth[at - 1] / 2 + gaps[at - 1] + depth[at] / 2);
    return pos;
  };
  let pos = rankPos();
  if (!td) {
    for (const [id, span] of spans) {
      const length = pos[span.max] + depth[span.max] / 2 - (pos[span.min] - depth[span.min] / 2) + 2 * PAD;
      if (titleOf.get(id) > length) gaps[span.max] += titleOf.get(id) - length;
    }
    pos = rankPos();
  }
  for (const layer of layers) for (const n of layer) n.along = pos[n.rank];

  // ---- routes ------------------------------------------------------------------------
  const ports = new Map();
  const spread = (n, key, entries) => {
    entries.sort((a, b) => a.toward - b.toward || a.index - b.index);
    const width = entries.length < 2 ? 0 : Math.min(across(n) * (n.node.shape === "diamond" ? 0.3 : 0.6), (entries.length - 1) * 14);
    entries.forEach((entry, i) => ports.set(`${key}:${entry.index}`, entries.length < 2 ? 0 : -width / 2 + (i * width) / (entries.length - 1)));
  };
  for (const layer of layers) {
    for (const n of layer.filter((candidate) => candidate.node)) {
      const out = [];
      const into = [];
      chains.forEach((chain, index) => {
        if (chain.path[0] === n) out.push({ index, toward: chain.path[1].x });
        if (chain.path[chain.path.length - 1] === n) into.push({ index, toward: chain.path[chain.path.length - 2].x });
      });
      spread(n, `out:${n.id}`, out);
      spread(n, `in:${n.id}`, into);
    }
  }
  const port = (n, offset, side) => {
    const half = along(n) / 2;
    const reach = n.node.shape === "diamond" ? half * (1 - Math.abs(offset) / (across(n) / 2)) : half;
    return { across: n.x + offset, along: n.along + side * reach };
  };
  const screen = (point) => (td ? { x: point.across, y: point.along } : { x: point.along, y: point.across });
  const axis = (sign) => (td ? { dx: 0, dy: sign } : { dx: sign, dy: 0 });

  const routes = chains.map((chain, index) => {
    const first = chain.path[0];
    const last = chain.path[chain.path.length - 1];
    const points = [
      port(first, ports.get(`out:${first.id}:${index}`), 1),
      ...chain.path.slice(1, -1).map((n) => ({ across: n.x, along: n.along })),
      port(last, ports.get(`in:${last.id}:${index}`), -1)
    ];
    const tipIndex = chain.reversed ? 0 : points.length - 1;
    const tip = { ...points[tipIndex] };
    points[tipIndex] = { ...tip, along: tip.along + (chain.reversed ? ARROW : -ARROW) };
    const segments = [];
    for (let i = 0; i + 1 < points.length; i += 1) {
      const [p, q] = [points[i], points[i + 1]];
      const middle = (p.along + q.along) / 2;
      segments.push([p, { across: p.across, along: middle }, { across: q.across, along: middle }, q].map(screen));
    }
    const g = Math.floor((points.length - 2) / 2);
    const label = links[index].label ? screen({ across: (points[g].across + points[g + 1].across) / 2, along: (points[g].along + points[g + 1].along) / 2 }) : null;
    return { index, segments, arrow: { ...screen(tip), ...axis(chain.reversed ? -1 : 1) }, label };
  });

  const loopRoutes = loops.map((loop) => {
    const n = layers.flat().find((candidate) => candidate.node === loop.node);
    const reach = (offset) => (n.node.shape === "diamond" ? (across(n) / 2) * (1 - Math.abs(offset) / (along(n) / 2)) : across(n) / 2);
    const d = along(n) / 3;
    const start = { across: n.x + reach(d), along: n.along - d };
    const tip = { across: n.x + reach(d), along: n.along + d };
    const end = { across: tip.across + ARROW, along: tip.along };
    const bend = n.x + across(n) / 2 + LOOP;
    const segment = [start, { across: bend, along: start.along - 10 }, { across: bend, along: end.along + 10 }, end].map(screen);
    const label = loop.label ? screen({ across: bend + 6 + labelAcross(loop.label) / 2, along: n.along }) : null;
    return { segments: [segment], arrow: { ...screen(tip), ...(td ? { dx: -1, dy: 0 } : { dx: 0, dy: -1 }) }, label };
  });

  // ---- boxes, bounds and the shift into the canvas -----------------------------------
  const boxes = clusters.map((cluster) => {
    const span = spans.get(cluster.id);
    const { low, high } = box(cluster.id);
    const start = pos[span.min] - depth[span.min] / 2 - PAD - titleAlong;
    const end = Math.max(pos[span.max] + depth[span.max] / 2 + PAD, td ? -Infinity : start + titleOf.get(cluster.id));
    const a = screen({ across: low, along: start });
    const b = screen({ across: high, along: end });
    return { id: cluster.id, x: a.x, y: a.y, width: b.x - a.x, height: b.y - a.y };
  });
  const nodes = layers.flat().filter((n) => n.node).map((n) => ({ node: n.node, ...screen({ across: n.x, along: n.along }) }));

  const xs = [];
  const ys = [];
  const add = (x, y) => (xs.push(x), ys.push(y));
  for (const n of nodes) add(n.x - n.node.width / 2, n.y - n.node.height / 2), add(n.x + n.node.width / 2, n.y + n.node.height / 2);
  for (const b of boxes) add(b.x, b.y), add(b.x + b.width, b.y + b.height);
  const labelled = [...routes.map((route) => [route, links[route.index].label]), ...loopRoutes.map((route, i) => [route, loops[i].label])];
  for (const [route, size] of labelled) {
    for (const segment of route.segments) for (const p of segment) add(p.x, p.y);
    if (route.label) add(route.label.x - size.width / 2 - 4, route.label.y - size.height / 2 - 2), add(route.label.x + size.width / 2 + 4, route.label.y + size.height / 2 + 2);
  }
  const dx = MARGIN - Math.min(...xs);
  const dy = MARGIN - Math.min(...ys);
  const shift = (p) => ({ x: p.x + dx, y: p.y + dy });
  const moveRoute = (route) => ({
    ...route,
    segments: route.segments.map((segment) => segment.map(shift)),
    arrow: { ...route.arrow, ...shift(route.arrow) },
    label: route.label ? shift(route.label) : null
  });
  return {
    width: Math.max(...xs) + dx + MARGIN,
    height: Math.max(...ys) + dy + MARGIN,
    nodes: nodes.map((n) => ({ ...n, ...shift(n) })),
    boxes: boxes.map((b) => ({ ...b, ...shift(b) })),
    routes: routes.map(moveRoute),
    loops: loopRoutes.map(moveRoute)
  };
}
