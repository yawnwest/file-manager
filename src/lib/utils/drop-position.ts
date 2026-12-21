/** A position as Tauri's drag-and-drop events report it */
export interface DropPosition {
  x: number;
  y: number;
}

export interface DropView {
  /** Running on Windows */
  windows: boolean;
  /** Size of the webview in physical pixels (wry measures drop positions from its top edge) */
  physicalWidth: number;
  physicalHeight: number;
  /** Physical pixels per logical point of the window */
  scaleFactor: number;
  /** Size of the page in CSS pixels (`window.innerWidth/Height`), smaller than in points when zoomed in */
  cssWidth: number;
  cssHeight: number;
}

/**
 * Turns a drag-and-drop position into CSS pixels of the page, as `document.elementFromPoint` takes them.
 * Despite the type `PhysicalPosition`, Tauri passes on what the platform's webview reports (wry 0.58):
 * physical pixels on Windows (WebView2), logical points on macOS (WKWebView) and Linux (WebKitGTK). None
 * of them accounts for the page zoom, so the factor comes from the page's width in each unit.
 *
 * wry measures from the top of the webview's frame. On recent macOS that frame reaches under the title bar
 * while the page starts below it, so a position would land a title bar's height too low: the part of the
 * webview's height that the page does not show is taken off at the top.
 */
export function dropPositionToCss(position: DropPosition, view: DropView): DropPosition {
  const units = view.windows ? view.scaleFactor : 1;
  const unitsWide = (view.physicalWidth / view.scaleFactor) * units;
  const unitsHigh = (view.physicalHeight / view.scaleFactor) * units;
  const perCssPixel = view.cssWidth > 0 && unitsWide > 0 ? unitsWide / view.cssWidth : 1;
  const hiddenTop = view.cssHeight > 0 ? Math.max(0, unitsHigh - view.cssHeight * perCssPixel) : 0;
  return { x: position.x / perCssPixel, y: (position.y - hiddenTop) / perCssPixel };
}
