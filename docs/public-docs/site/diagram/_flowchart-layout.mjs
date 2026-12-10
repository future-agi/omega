/**
 * @module diagram/_flowchart-layout
 *
 * Layered layout, part one: which layer (rank) each node sits in, and the order of the
 * nodes within each layer. Part two (coordinates and edge routes) is _flowchart-place.mjs.
 *
 *   1. Cycles are broken: a depth-first walk in declaration order marks each link that
 *      closes a cycle, and that link is laid out reversed (it is still drawn pointing the
 *      way it was written).
 *   2. Ranks: longest path from the sources, then each source is pulled down to sit just
 *      above its nearest successor.
 *   3. A link spanning several ranks gets a dummy node in each rank it crosses, so it is
 *      routed around the nodes in between. A subgraph gets a placeholder in any rank its
 *      box spans but none of its nodes sits in, so the ordering keeps it one block there.
 *   4. Order: a depth-first initial order, then barycenter sweeps down and up, keeping the
 *      order with the fewest crossings. A subgraph's nodes stay one contiguous block in
 *      every rank, and subgraphs keep the same left-to-right order in every rank, so their
 *      boxes can never overlap.
 *
 * Everything is deterministic: ties fall back to declaration order.
 */

const SWEEPS = 16;

/**
 * @param {Array<{ id: string, cluster: string | null }>} nodes  in declaration order
 * @param {Array<{ from: string, to: string }>} edges  in declaration order, self-links excluded
 * @param {string[]} clusterIds  subgraph ids in declaration order
 * @returns {{ layers: object[][], chains: object[], spans: Map<string, { min: number, max: number }> }}
 *   `chains[i]` is edge i's path through the layers: `{ path, reversed }`, `path` running
 *   from the lower rank to the higher.
 */
export function rankAndOrder(nodes, edges, clusterIds) {
  const reversed = backEdges(nodes, edges);
  const oriented = edges.map((edge, index) => (reversed.has(index) ? { from: edge.to, to: edge.from } : edge));
  const rank = assignRanks(nodes, oriented);

  const lnodes = new Map(nodes.map((node) => [node.id, lnode({ id: node.id, node, rank: rank.get(node.id), cluster: node.cluster })]));
  const all = [...lnodes.values()];
  const chains = oriented.map((edge, index) => {
    const from = lnodes.get(edge.from);
    const to = lnodes.get(edge.to);
    const cluster = from.cluster && from.cluster === to.cluster ? from.cluster : null;
    const path = [from];
    for (let at = from.rank + 1; at < to.rank; at += 1) {
      const dummy = lnode({ id: `${edge.from}->${edge.to}#${index}@${at}`, rank: at, cluster, dummy: true });
      all.push(dummy);
      path.push(dummy);
    }
    path.push(to);
    for (let step = 1; step < path.length; step += 1) {
      path[step - 1].succs.push(path[step]);
      path[step].preds.push(path[step - 1]);
    }
    return { path, reversed: reversed.has(index) };
  });

  const spans = new Map();
  for (const node of all) {
    if (!node.cluster) continue;
    const span = spans.get(node.cluster) ?? { min: node.rank, max: node.rank };
    span.min = Math.min(span.min, node.rank);
    span.max = Math.max(span.max, node.rank);
    spans.set(node.cluster, span);
  }
  for (const id of clusterIds) {
    const span = spans.get(id);
    for (let at = span.min; at <= span.max; at += 1) {
      if (!all.some((node) => node.cluster === id && node.rank === at)) all.push(lnode({ id: `${id}@${at}`, rank: at, cluster: id, hold: true }));
    }
  }

  const layers = initialOrder(all, nodes.map((node) => lnodes.get(node.id)));
  const clusterRank = new Map(clusterIds.map((id, index) => [id, index]));
  for (let at = 0; at < layers.length; at += 1) layers[at] = sortLayer(layers[at], (node) => node.pos, clusterRank);
  order(layers, clusterIds);
  return { layers, chains, spans };
}

function lnode(fields) {
  return { cluster: null, dummy: false, hold: false, node: null, preds: [], succs: [], pos: 0, ...fields };
}

/** The indexes of the links that close a cycle, found depth-first in declaration order. */
function backEdges(nodes, edges) {
  const out = new Map(nodes.map((node) => [node.id, []]));
  edges.forEach((edge, index) => out.get(edge.from).push({ to: edge.to, index }));
  const state = new Map();
  const back = new Set();
  const visit = (id) => {
    state.set(id, 1);
    for (const { to, index } of out.get(id)) {
      if (state.get(to) === 1) back.add(index);
      else if (!state.has(to)) visit(to);
    }
    state.set(id, 2);
  };
  for (const node of nodes) if (!state.has(node.id)) visit(node.id);
  return back;
}

/** Longest path from the sources; then each source moves down next to its nearest successor. */
function assignRanks(nodes, edges) {
  const incoming = new Map(nodes.map((node) => [node.id, []]));
  const outgoing = new Map(nodes.map((node) => [node.id, []]));
  for (const edge of edges) {
    incoming.get(edge.to).push(edge.from);
    outgoing.get(edge.from).push(edge.to);
  }
  const rank = new Map();
  const waiting = new Map(nodes.map((node) => [node.id, incoming.get(node.id).length]));
  const queue = nodes.filter((node) => waiting.get(node.id) === 0).map((node) => node.id);
  for (const id of queue) rank.set(id, 0);
  while (queue.length > 0) {
    const id = queue.shift();
    for (const next of outgoing.get(id)) {
      rank.set(next, Math.max(rank.get(next) ?? 0, rank.get(id) + 1));
      waiting.set(next, waiting.get(next) - 1);
      if (waiting.get(next) === 0) queue.push(next);
    }
  }
  for (const node of nodes) {
    const successors = outgoing.get(node.id);
    if (incoming.get(node.id).length === 0 && successors.length > 0) {
      rank.set(node.id, Math.min(...successors.map((next) => rank.get(next))) - 1);
    }
  }
  return rank;
}

/** Layers in depth-first order from the nodes in declaration order; placeholders last. */
function initialOrder(all, roots) {
  const depth = Math.max(0, ...all.map((node) => node.rank)) + 1;
  const layers = Array.from({ length: depth }, () => []);
  const seen = new Set();
  const visit = (node) => {
    if (seen.has(node)) return;
    seen.add(node);
    layers[node.rank].push(node);
    for (const next of node.succs) visit(next);
  };
  for (const root of roots) visit(root);
  for (const node of all) if (!seen.has(node)) visit(node);
  for (const layer of layers) layer.forEach((node, index) => (node.pos = index));
  return layers;
}

/**
 * Sort one layer by `keyOf`, keeping each subgraph's nodes contiguous and the subgraphs in
 * `clusterRank` order: free nodes go where their keys put them, and the subgraph blocks
 * fill the slots the subgraphs' keys chose, in the global subgraph order.
 */
export function sortLayer(layer, keyOf, clusterRank) {
  const blocks = [];
  const byCluster = new Map();
  layer.forEach((node, index) => {
    let block = node.cluster ? byCluster.get(node.cluster) : null;
    if (!block) {
      block = { cluster: node.cluster, members: [], first: index };
      blocks.push(block);
      if (node.cluster) byCluster.set(node.cluster, block);
    }
    block.members.push(node);
  });
  for (const block of blocks) block.value = block.members.reduce((sum, node) => sum + keyOf(node), 0) / block.members.length;
  blocks.sort((left, right) => left.value - right.value || left.first - right.first);
  const slots = blocks.flatMap((block, index) => (block.cluster ? [index] : []));
  const inOrder = slots.map((slot) => blocks[slot]).sort((left, right) => clusterRank.get(left.cluster) - clusterRank.get(right.cluster));
  slots.forEach((slot, index) => (blocks[slot] = inOrder[index]));
  for (const block of blocks) {
    if (block.cluster) block.members.sort((left, right) => keyOf(left) - keyOf(right) || left.pos - right.pos);
  }
  const sorted = blocks.flatMap((block) => block.members);
  sorted.forEach((node, index) => (node.pos = index));
  return sorted;
}

/** Barycenter sweeps, keeping the best order seen. */
function order(layers, clusterIds) {
  let best = { crossings: crossings(layers), layers: layers.map((layer) => [...layer]) };
  for (let sweep = 0; sweep < SWEEPS && best.crossings > 0; sweep += 1) {
    const down = sweep % 2 === 0;
    const ranking = globalClusterRank(layers, clusterIds);
    const indexes = [...layers.keys()];
    for (const at of down ? indexes.slice(1) : indexes.reverse().slice(1)) {
      const keyOf = (node) => {
        const neighbours = down ? node.preds : node.succs;
        return neighbours.length === 0 ? node.pos : neighbours.reduce((sum, next) => sum + next.pos, 0) / neighbours.length;
      };
      layers[at] = sortLayer(layers[at], keyOf, ranking);
    }
    const count = crossings(layers);
    if (count < best.crossings) best = { crossings: count, layers: layers.map((layer) => [...layer]) };
  }
  best.layers.forEach((layer, at) => {
    layers[at] = layer;
    layer.forEach((node, index) => (node.pos = index));
  });
  // One subgraph order for every layer, whichever sweep each layer's order came from.
  const final = globalClusterRank(layers, clusterIds);
  for (let at = 0; at < layers.length; at += 1) layers[at] = sortLayer(layers[at], (node) => node.pos, final);
}

/** Subgraphs ranked by the mean relative position of their nodes; ties in declaration order. */
function globalClusterRank(layers, clusterIds) {
  const totals = new Map(clusterIds.map((id) => [id, { sum: 0, count: 0 }]));
  for (const layer of layers) {
    for (const node of layer) {
      if (!node.cluster) continue;
      const total = totals.get(node.cluster);
      total.sum += layer.length > 1 ? node.pos / (layer.length - 1) : 0.5;
      total.count += 1;
    }
  }
  const mean = (id) => totals.get(id).sum / Math.max(1, totals.get(id).count);
  const sorted = [...clusterIds].sort((left, right) => mean(left) - mean(right) || clusterIds.indexOf(left) - clusterIds.indexOf(right));
  return new Map(sorted.map((id, index) => [id, index]));
}

/** Edge crossings between adjacent layers. */
export function crossings(layers) {
  let total = 0;
  for (let at = 0; at + 1 < layers.length; at += 1) {
    const pairs = layers[at].flatMap((node) => node.succs.map((next) => [node.pos, next.pos]));
    for (let left = 0; left < pairs.length; left += 1) {
      for (let right = left + 1; right < pairs.length; right += 1) {
        if ((pairs[left][0] - pairs[right][0]) * (pairs[left][1] - pairs[right][1]) < 0) total += 1;
      }
    }
  }
  return total;
}
