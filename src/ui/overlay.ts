/**
 * overlay.ts — Geometry shared by the extension's overlays.
 */

/**
 * Columns a record's details ask for: twice the `min(80, terminal width)` pi gives an overlay with no width
 * of its own. pi clamps the result, so a narrow terminal gets its own width and never more.
 */
export const DETAILS_OVERLAY_COLUMNS = 160;

/**
 * Content rows an overlay may paint: the terminal's rows minus the box's own chrome (borders,
 * header, footer). Nothing is held back for the surface behind, because an overlay paints over it,
 * but the chrome is part of the frame's height and a frame taller than the terminal is composited
 * past its last line, which is the footer's bottom border.
 * Each overlay counts its own chrome, so one restyle cannot leave an overlay rendering more rows than
 * the window shows.
 */
export function overlayViewportRows(terminalRows: number, chromeRows: number): number {
  // shortcut: a terminal shorter than the chrome alone still overflows; upgrade by dropping header rows
  // if a terminal that short turns out to be worth painting.
  return Math.max(0, terminalRows - chromeRows);
}
