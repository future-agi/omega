// The task tree canvas (UX spec §4.15): one concern. The tree as the folded events describe it, laid out top
// down (tidy-layout.ts). Each card: the task's goal on one line, its assignee in small text, a verdict chip
// (Pass, Fail, Uncertain, Not checked), "×2" on a task solved twice, and a status word while it works, is split or
// was given up; a revised or pruned task is dashed and faded with that word. A new card fades in once (not under
// reduced motion). A tree wider than the canvas is shrunk to fit (down to TREE_MIN_SCALE), then scrolls. The whole
// tree is in the DOM, each card a button that opens the task's panel.

import { useEffect, useMemo, useRef, useState, type ReactElement, type RefObject } from "react";
import type { StudioTreeFold, StudioTreeFoldNode } from "@omega/studio-protocol/client";
import { layoutTaskTree, TREE_CARD_HEIGHT, TREE_CARD_WIDTH } from "./tidy-layout.js";
import { attemptsMark, taskMark, taskStatusWord, verdictLook } from "./tree-words.js";

/** Statuses a card names; the verdict chip already says the rest (Pass for verified, Not checked before a check). */
const SHOWN_STATUSES: ReadonlySet<string> = new Set(["solving", "decomposed", "abandoned"]);

export interface TaskTreeCanvasProps {
  readonly fold: StudioTreeFold;
  readonly selectedNodeId: string | undefined;
  readonly onSelect: (nodeId: string) => void;
  /** What to say when there is no tree to draw. */
  readonly empty: string;
}

/** The smallest the tree is shrunk to fit the canvas's width; a wider tree scrolls instead. */
export const TREE_MIN_SCALE = 0.7;

/** How much the tree is shrunk so its width fits the canvas (1 when it fits as is). */
function useFitScale(scroller: RefObject<HTMLDivElement | null>, width: number): number {
  const [available, setAvailable] = useState(0);
  useEffect(() => {
    const element = scroller.current;
    if (element === null) return;
    const observer = new ResizeObserver(() => setAvailable(element.clientWidth));
    observer.observe(element);
    setAvailable(element.clientWidth);
    return () => observer.disconnect();
  }, [scroller]);
  return available === 0 || width <= available ? 1 : Math.max(TREE_MIN_SCALE, available / width);
}

export function TaskTreeCanvas({ fold, selectedNodeId, onSelect, empty }: TaskTreeCanvasProps): ReactElement {
  const layout = useMemo(() => layoutTaskTree(fold.nodes), [fold.nodes]);
  const byId = useMemo(() => new Map(fold.nodes.map((node) => [node.id, node])), [fold.nodes]);
  const scroller = useRef<HTMLDivElement>(null);
  const scale = useFitScale(scroller, layout.width);
  // Keep the selected card in view (a deep link, j and k), once the tree that holds it is drawn: a link opens before it is.
  const drawn = selectedNodeId !== undefined && byId.has(selectedNodeId);
  useEffect(() => {
    if (!drawn) return;
    scroller.current?.querySelector(`[data-tree-node-id="${CSS.escape(selectedNodeId)}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [selectedNodeId, drawn]);
  return (
    <div className="canvas tree-canvas" data-testid="tree-canvas" data-tree={fold.tree ?? ""} data-events={fold.events} ref={scroller}
      role="region" aria-label="Task tree">
      {fold.nodes.length === 0
        ? <p className="canvas-empty">{empty}</p>
        : (
          <div className="tree-fit" style={{ width: layout.width * scale, height: layout.height * scale }}>
            <div className="tree-plane" data-scale={scale.toFixed(3)}
              style={{ width: layout.width, height: layout.height, transform: scale === 1 ? undefined : `scale(${scale})` }}>
              <svg className="tree-edges" width={layout.width} height={layout.height} aria-hidden="true">
                {layout.edges.map((edge) => (
                  <path key={edge.childId} d={edge.path} data-tree-edge={`${edge.parentId}>${edge.childId}`}
                    className={byId.get(edge.childId)?.status === "pruned" ? "tree-edge tree-edge-pruned" : "tree-edge"} />
                ))}
              </svg>
              <ol className="tree-cards">
                {layout.tasks.map((place) => (
                  <li key={place.id} style={{ left: place.x, top: place.y, width: TREE_CARD_WIDTH, height: TREE_CARD_HEIGHT }} className="tree-slot">
                    <TaskCard node={byId.get(place.id)!} selected={place.id === selectedNodeId} onSelect={onSelect} />
                  </li>
                ))}
              </ol>
            </div>
          </div>
        )}
    </div>
  );
}

interface TaskCardProps {
  readonly node: StudioTreeFoldNode;
  readonly selected: boolean;
  readonly onSelect: (id: string) => void;
}

function TaskCard({ node, selected, onSelect }: TaskCardProps): ReactElement {
  const verdict = verdictLook(node.verdict);
  const mark = taskMark(node);
  const again = attemptsMark(node.attempts);
  const label = [node.goal, taskStatusWord(node.status), `verdict ${verdict.word}`, again === undefined ? "" : `solved ${node.attempts} times`, mark ?? ""]
    .filter(Boolean).join(", ");
  return (
    <button
      type="button" className="tree-card" data-testid="tree-node" data-tree-node-id={node.id} data-parent-id={node.parentId ?? ""}
      data-status={node.status} data-verdict={node.verdict ?? "none"} data-attempts={node.attempts} data-mark={mark ?? ""}
      data-selected={selected} aria-pressed={selected} aria-label={label} title={node.goal} onClick={() => onSelect(node.id)}
    >
      <span className="tree-card-goal">{node.goal}</span>
      <span className="tree-card-meta">
        <span className={`tree-chip tone-${verdict.tone}`} data-testid="verdict-chip">{verdict.word}</span>
        {again !== undefined && <span className="tree-again" data-testid="tree-again">{again}</span>}
        {mark !== undefined && <span className="tree-mark">{mark}</span>}
        {SHOWN_STATUSES.has(node.status) && <span className="tree-card-status">{taskStatusWord(node.status)}</span>}
        {node.assignee !== null && <span className="tree-card-assignee">{node.assignee}</span>}
      </span>
    </button>
  );
}
