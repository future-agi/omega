// The map's zoom controls (one concern): zoom in, zoom out, Fit and the minimap, drawn from the first paint, with the keys
// + - 0 and a ctrl+wheel step of about 1.15x. They sit inside the flow (its viewport is theirs), at the pane's top right.

import { MiniMap, Panel, useReactFlow } from "@xyflow/react";
import { useEffect, type ReactElement, type RefObject } from "react";
import { stepZoom, wheelFactor, zoomAbout } from "./map-scale.js";

export interface MapControlsProps {
  /** The canvas element: the keys and the wheel are read on it. */
  readonly host: RefObject<HTMLElement>;
  /** Asks for a fit. */
  readonly fit: () => void;
  /** The person moved the map (a zoom step): it keeps where they put it until Fit. */
  readonly onMoved: () => void;
  /** The map is where the person put it (not where Fit put it). */
  readonly moved: boolean;
  readonly minimap: boolean;
  readonly toggleMinimap: () => void;
}

export function MapControls({ host, fit, onMoved, moved, minimap, toggleMinimap }: MapControlsProps): ReactElement {
  const flow = useReactFlow();
  const zoomBy = (direction: 1 | -1) => {
    const { x, y, zoom: now } = flow.getViewport();
    const pane = host.current?.getBoundingClientRect();
    // The middle of what is on screen: on a phone the pane can be wider than the map panel, which scrolls sideways.
    const next = zoomAbout({ x, y, zoom: now }, stepZoom(now, direction), (host.current?.scrollLeft ?? 0) + (pane?.width ?? 0) / 2, (pane?.height ?? 0) / 2);
    onMoved();
    void flow.setViewport(next, { duration: 120 });
  };
  const zoomByRef = { current: zoomBy };
  zoomByRef.current = zoomBy;
  useEffect(() => {
    const element = host.current;
    if (element === null) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      // The flow would zoom by its own step (about 2x a notch); this one is the steady step.
      event.preventDefault();
      event.stopPropagation();
      const view = flow.getViewport();
      const pane = element.getBoundingClientRect();
      onMoved();
      void flow.setViewport(zoomAbout(view, view.zoom * wheelFactor(event.deltaY, event.deltaMode), event.clientX - pane.left + element.scrollLeft, event.clientY - pane.top));
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target !== null && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      if (event.key === "+" || event.key === "=") zoomByRef.current(1);
      else if (event.key === "-" || event.key === "_") zoomByRef.current(-1);
      else if (event.key === "0") fit();
      else return;
      event.preventDefault();
    };
    element.addEventListener("wheel", onWheel, { capture: true, passive: false });
    element.addEventListener("keydown", onKey);
    return () => { element.removeEventListener("wheel", onWheel, { capture: true }); element.removeEventListener("keydown", onKey); };
  }, [flow, host, fit, onMoved]);
  return (
    <>
      <Panel position="top-right" className="map-controls" data-testid="map-controls">
        <button type="button" className="map-control" onClick={() => zoomBy(1)} data-testid="map-zoom-in"
          aria-label="Zoom in" title="Zoom in (+). The keys work while the map has focus: click the map first.">+</button>
        <button type="button" className="map-control" onClick={() => zoomBy(-1)} data-testid="map-zoom-out"
          aria-label="Zoom out" title="Zoom out (-). The keys work while the map has focus: click the map first.">−</button>
        <button type="button" className="map-control map-control-fit" onClick={fit} data-testid="map-fit" data-moved={moved} title="Fit the whole map (0 or f, once you click the map)">Fit</button>
        <button type="button" className="map-control map-control-minimap" onClick={toggleMinimap} aria-pressed={minimap} data-testid="map-minimap-toggle"
          title={minimap ? "Hide the overview" : "Show an overview of the whole map"}>Overview</button>
      </Panel>
      {minimap && <MiniMap pannable zoomable className="map-minimap" ariaLabel="Overview of the map" />}
    </>
  );
}
