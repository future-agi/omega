// Positions for a task tree: one concern, pure. A top-down tidy tree: each leaf takes the next slot from the
// left, a parent sits centred over its first and last child, every depth is one row, and no two cards overlap.
// Children keep the order the tree made them in. Positions are the cards' top-left corners.

export const TREE_CARD_WIDTH = 208;
export const TREE_CARD_HEIGHT = 64;
export const TREE_GAP_X = 24;
export const TREE_GAP_Y = 56;
export const TREE_MARGIN = 24;

export interface TreeLayoutInput {
  readonly id: string;
  readonly parentId: string | null;
}

export interface PlacedTask {
  readonly id: string;
  readonly x: number;
  readonly y: number;
}

export interface TreeEdgeLine {
  readonly parentId: string;
  readonly childId: string;
  /** An SVG path from the parent's bottom centre to the child's top centre. */
  readonly path: string;
}

export interface TaskTreeLayout {
  readonly tasks: readonly PlacedTask[];
  readonly edges: readonly TreeEdgeLine[];
  readonly width: number;
  readonly height: number;
}

export function layoutTaskTree(nodes: readonly TreeLayoutInput[]): TaskTreeLayout {
  const ids = new Set(nodes.map((node) => node.id));
  const children = new Map<string | null, string[]>();
  // A task whose parent is not (yet) known is drawn as a root, so nothing is ever hidden.
  for (const node of nodes) {
    const parent = node.parentId !== null && ids.has(node.parentId) ? node.parentId : null;
    const list = children.get(parent) ?? [];
    list.push(node.id);
    children.set(parent, list);
  }
  const placed = new Map<string, { x: number; depth: number }>();
  let nextSlot = 0;
  const place = (id: string, depth: number, trail: ReadonlySet<string>): number => {
    const kids = (children.get(id) ?? []).filter((kid) => !trail.has(kid));
    let x: number;
    if (kids.length === 0) x = nextSlot++ * (TREE_CARD_WIDTH + TREE_GAP_X);
    else {
      const within = new Set([...trail, id]);
      const xs = kids.map((kid) => place(kid, depth + 1, within));
      x = (xs[0]! + xs[xs.length - 1]!) / 2;
    }
    placed.set(id, { x, depth });
    return x;
  };
  for (const root of children.get(null) ?? []) place(root, 0, new Set([root]));
  const tasks = nodes.flatMap((node) => {
    const at = placed.get(node.id);
    return at === undefined ? [] : [{ id: node.id, x: TREE_MARGIN + at.x, y: TREE_MARGIN + at.depth * (TREE_CARD_HEIGHT + TREE_GAP_Y) }];
  });
  const position = new Map(tasks.map((task) => [task.id, task]));
  const edges: TreeEdgeLine[] = [];
  for (const node of nodes) {
    const child = position.get(node.id);
    const parent = node.parentId === null ? undefined : position.get(node.parentId);
    if (child === undefined || parent === undefined) continue;
    const from = { x: parent.x + TREE_CARD_WIDTH / 2, y: parent.y + TREE_CARD_HEIGHT };
    const to = { x: child.x + TREE_CARD_WIDTH / 2, y: child.y };
    const middle = (from.y + to.y) / 2;
    edges.push({ parentId: node.parentId!, childId: node.id, path: `M${from.x},${from.y} C${from.x},${middle} ${to.x},${middle} ${to.x},${to.y}` });
  }
  const width = Math.max(0, ...tasks.map((task) => task.x + TREE_CARD_WIDTH)) + TREE_MARGIN;
  const height = Math.max(0, ...tasks.map((task) => task.y + TREE_CARD_HEIGHT)) + TREE_MARGIN;
  return { tasks, edges, width, height };
}
