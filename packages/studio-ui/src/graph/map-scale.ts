// Where the map sits in its pane (STUDIO-10X §6.3 "Scale floor"): one concern, pure. The map is fitted to its pane
// but never drawn below MAP_ZOOM_FLOOR of its size (13 px card text stays at least 11 px) and never above 1. A graph
// that fits at that scale is centred; one too tall for it starts at its top, and one too wide opens with its first step in
// the middle of the pane (its left edge can be empty where the graph begins), and scrolls inside the pane instead of
// shrinking. Down the pane, a graph that is taller than the usual padding leaves room for at
// the floor keeps only MAP_TALL_PADDING above it (lane S2-GRAPH-B): centred when it then fits, else from its top, so
// as much of it as the floor allows is in view on first open (Draft and review at 1440 × 900: every step's name and
// every condition; the rest of its last card scrolls into view).

export const MAP_ZOOM_FLOOR = 0.85;
export const MAP_ZOOM_CEILING = 1;
/** Room kept between the graph and the pane's edges, in screen pixels. */
export const MAP_PADDING = 32;
/** The room kept above and below a graph too tall for MAP_PADDING at the floor. */
export const MAP_TALL_PADDING = 12;

export interface Bounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface MapViewport {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
}

/**
 * Whether two viewports show the same thing (to half a pixel and a thousandth of a zoom): a move that ends where the
 * map already was is no move (a click on the pane), and one that ends anywhere else is a person's pan or zoom.
 */
export function sameViewport(a: MapViewport, b: MapViewport): boolean {
  return Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5 && Math.abs(a.zoom - b.zoom) < 0.001;
}

/** The pane edges a graph runs past at `viewport` (it continues there: the map pans to show it). */
export function edgesPast(bounds: Bounds, viewport: MapViewport, width: number, height: number): { left: boolean; right: boolean; top: boolean; bottom: boolean } {
  const left = bounds.x * viewport.zoom + viewport.x;
  const top = bounds.y * viewport.zoom + viewport.y;
  return {
    left: left < -1, top: top < -1,
    right: left + bounds.width * viewport.zoom > width + 1, bottom: top + bounds.height * viewport.zoom > height + 1
  };
}

/**
 * The viewport that shows `bounds` (graph units) in a `width` × `height` pane at a readable scale. `start` is the box of the
 * step the graph begins with: a graph too wide for the pane has it in the middle, or as near to it as leaves no room beside
 * the graph; without it the graph starts at its left edge.
 */
export function fitMap(bounds: Bounds, width: number, height: number, floor = MAP_ZOOM_FLOOR, ceiling = MAP_ZOOM_CEILING, start?: Bounds): MapViewport {
  const roomX = Math.max(1, width - MAP_PADDING * 2);
  const roomY = Math.max(1, height - MAP_PADDING * 2);
  const fit = Math.min(roomX / Math.max(1, bounds.width), roomY / Math.max(1, bounds.height));
  const zoom = Math.min(ceiling, Math.max(floor, fit));
  const drawnX = bounds.width * zoom;
  const drawnY = bounds.height * zoom;
  const left = MAP_PADDING - bounds.x * zoom;
  const right = width - MAP_PADDING - (bounds.x + bounds.width) * zoom;
  const x = drawnX <= roomX ? (width - drawnX) / 2 - bounds.x * zoom
    : start === undefined ? left : Math.min(left, Math.max(right, width / 2 - (start.x + start.width / 2) * zoom));
  const y = drawnY <= Math.max(roomY, height - MAP_TALL_PADDING * 2) ? (height - drawnY) / 2 - bounds.y * zoom : MAP_TALL_PADDING - bounds.y * zoom;
  return { x: Math.round(x), y: Math.round(y), zoom };
}

/**
 * The viewport of the Fit control: every node inside the pane with its padding, at any width. It is fitMap with no
 * readable floor (a graph wider than the pane at the floor is drawn smaller, down to the map's own minimum zoom).
 */
export function fitWholeMap(bounds: Bounds, width: number, height: number, start?: Bounds): MapViewport {
  return fitMap(bounds, width, height, MAP_ZOOM_MIN, MAP_ZOOM_CEILING, start);
}

/** The window width below which the zoom controls are a row along the map's bottom (map.css says the same). */
export const MAP_NARROW_QUERY = "(max-width: 599px)";
/** The strip that row takes (44 px controls and their 8 px margin, and a little air): no card is fitted under it. */
export const MAP_CONTROLS_INSET = 60;

/**
 * The map's fit in its pane: fitMap (or fitWholeMap once Fit was pressed). On a phone (`narrow`) it keeps the readable
 * floor too (card text and every target stay readable and touchable), fits above the zoom row, so the last card is not
 * under the controls, and centres a graph too wide for the pane across it: the start (the top of the middle lane) is in
 * view and both side lanes show as far as the floor allows, instead of only the right one being cut.
 */
export function fitPane(bounds: Bounds, width: number, height: number, whole: boolean, narrow = width < 600, start?: Bounds): MapViewport {
  if (!narrow) return whole ? fitWholeMap(bounds, width, height, start) : fitMap(bounds, width, height, MAP_ZOOM_FLOOR, MAP_ZOOM_CEILING, start);
  const view = fitMap(bounds, width, height - MAP_CONTROLS_INSET, whole ? MAP_ZOOM_MIN : MAP_ZOOM_FLOOR);
  return { ...view, x: Math.round((width - bounds.width * view.zoom) / 2 - bounds.x * view.zoom) };
}

/**
 * What to bring into view of the steps that run now: all of them where they fit into the pane together, else the first one;
 * nothing while one of them is in view.
 */
export function runningBox(running: readonly Bounds[], viewport: MapViewport, width: number, height: number): Bounds | undefined {
  const [first] = running;
  if (first === undefined || running.some((box) => inView(box, viewport, width, height))) return undefined;
  const x = Math.min(...running.map((box) => box.x)), y = Math.min(...running.map((box) => box.y));
  const all = { x, y, width: Math.max(...running.map((box) => box.x + box.width)) - x, height: Math.max(...running.map((box) => box.y + box.height)) - y };
  const fits = all.width * viewport.zoom <= width - MAP_PADDING * 2 && all.height * viewport.zoom <= height - MAP_PADDING * 2;
  return fits ? all : first;
}

/** Whether a node's box (graph units) lies wholly inside the pane at `viewport`. */
export function inView(box: Bounds, viewport: MapViewport, width: number, height: number): boolean {
  const left = box.x * viewport.zoom + viewport.x;
  const top = box.y * viewport.zoom + viewport.y;
  return left >= 0 && top >= 0 && left + box.width * viewport.zoom <= width && top + box.height * viewport.zoom <= height;
}

/** The viewport that brings `box` into view with the least move, keeping the zoom. */
export function revealBox(box: Bounds, viewport: MapViewport, width: number, height: number): MapViewport {
  const { zoom } = viewport;
  const left = box.x * zoom + viewport.x;
  const top = box.y * zoom + viewport.y;
  const right = left + box.width * zoom;
  const bottom = top + box.height * zoom;
  const dx = left < MAP_PADDING ? MAP_PADDING - left : right > width - MAP_PADDING ? width - MAP_PADDING - right : 0;
  const dy = top < MAP_PADDING ? MAP_PADDING - top : bottom > height - MAP_PADDING ? height - MAP_PADDING - bottom : 0;
  return { x: Math.round(viewport.x + dx), y: Math.round(viewport.y + dy), zoom };
}

/** One zoom step of the map's buttons and keys, and of one notch of the wheel with ctrl held (about 1.15x). */
export const MAP_ZOOM_STEP = 1.15;
/** How far a person may zoom out (the fit itself never goes below MAP_ZOOM_FLOOR). */
export const MAP_ZOOM_MIN = 0.4;
export const MAP_ZOOM_MAX = 2;

/** The zoom one step in (`direction` 1) or out (-1) from `zoom`, within the map's limits. */
export function stepZoom(zoom: number, direction: 1 | -1): number {
  return Math.min(MAP_ZOOM_MAX, Math.max(MAP_ZOOM_MIN, zoom * MAP_ZOOM_STEP ** direction));
}

/**
 * The zoom factor of a wheel event with ctrl held: one mouse notch (100 px, or 3 lines) is one step; a trackpad pinch
 * sends many small deltas, which add up to the same. Capped at two notches so a fast spin is not a jump.
 */
export function wheelFactor(deltaY: number, deltaMode: number): number {
  const pixels = deltaMode === 1 ? deltaY * 33 : deltaMode === 2 ? deltaY * 400 : deltaY;
  return MAP_ZOOM_STEP ** Math.max(-2, Math.min(2, -pixels / 100));
}

/** The viewport after zooming to `zoom` with the point (`px`, `py`) of the pane held still. */
export function zoomAbout(viewport: MapViewport, zoom: number, px: number, py: number): MapViewport {
  const next = Math.min(MAP_ZOOM_MAX, Math.max(MAP_ZOOM_MIN, zoom));
  const ratio = next / viewport.zoom;
  return { x: px - (px - viewport.x) * ratio, y: py - (py - viewport.y) * ratio, zoom: next };
}
