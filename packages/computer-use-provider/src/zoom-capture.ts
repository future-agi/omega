/**
 * The shared steps of a `zoom` capture, for the desktops and the controller (not exported from the
 * package): the region's `scrot` geometry, and the check that an image is exactly the region.
 */
import { parseComputerAction, type ComputerScreen, type ComputerZoomRegion } from "./actions.js";
import { pngSize } from "./desktop.js";

/**
 * Checks a zoom region against a screen and returns it with the `x,y,w,h` geometry
 * `scrot --autoselect` captures.
 *
 * @throws ComputerActionError for a region off the screen or outside the zoom size limits.
 */
export function scrotRegion(region: ComputerZoomRegion, screen: ComputerScreen): { readonly region: ComputerZoomRegion; readonly geometry: string } {
  const checked = (parseComputerAction({ type: "zoom", region }, screen) as { readonly region: ComputerZoomRegion }).region;
  const [x0, y0, x1, y1] = checked;
  return { region: checked, geometry: `${x0},${y0},${x1 - x0},${y1 - y0}` };
}

/**
 * Checks that `png` is a PNG of exactly `region`'s size and returns it; throws an error naming both
 * sizes otherwise, so a scaled or full-screen image is never passed off as the region.
 */
export function checkZoomPng(png: Uint8Array, region: ComputerZoomRegion): Uint8Array {
  const [x0, y0, x1, y1] = region;
  const size = pngSize(png);
  if (size === undefined) throw new Error("the zoomed screenshot was not a PNG");
  if (size.width !== x1 - x0 || size.height !== y1 - y0) {
    throw new Error(`the desktop returned a ${size.width}x${size.height} image for a ${x1 - x0}x${y1 - y0} zoom region`);
  }
  return png;
}
