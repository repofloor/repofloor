/** The camera's zoom limits and steps, apart from the renderer so they can be tested. */

export const MIN_ZOOM = 0.35;
export const MAX_ZOOM = 6;
/** One press of a zoom button: the same steps as the flat office's buttons. */
export const ZOOM_IN = 1.25;
export const ZOOM_OUT = 0.8;

/** The zoom after one step, kept inside the limits the wheel is kept inside. */
export function steppedZoom(zoom: number, factor: number): number {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom * factor));
}
