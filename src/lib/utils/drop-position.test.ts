import { describe, expect, it } from "vitest";
import { dropPositionToCss } from "./drop-position";

describe("dropPositionToCss", () => {
  it("takes points as CSS pixels on macOS and Linux without zoom", () => {
    const view = {
      windows: false,
      physicalWidth: 1600,
      physicalHeight: 1200,
      scaleFactor: 2,
      cssWidth: 800,
      cssHeight: 600,
    };
    expect(dropPositionToCss({ x: 100, y: 50 }, view)).toEqual({ x: 100, y: 50 });
  });

  it("divides points by the page zoom on macOS and Linux", () => {
    // zoomed to 200 %: 800 points show 400 CSS pixels
    const view = {
      windows: false,
      physicalWidth: 1600,
      physicalHeight: 1200,
      scaleFactor: 2,
      cssWidth: 400,
      cssHeight: 300,
    };
    expect(dropPositionToCss({ x: 100, y: 50 }, view)).toEqual({ x: 50, y: 25 });
  });

  it("divides physical pixels by the scale factor on Windows", () => {
    const view = {
      windows: true,
      physicalWidth: 1500,
      physicalHeight: 900,
      scaleFactor: 1.5,
      cssWidth: 1000,
      cssHeight: 600,
    };
    expect(dropPositionToCss({ x: 150, y: 300 }, view)).toEqual({ x: 100, y: 200 });
  });

  it("divides physical pixels by scale factor and page zoom on Windows", () => {
    // 150 % display scaling, zoomed to 200 %
    const view = {
      windows: true,
      physicalWidth: 1500,
      physicalHeight: 900,
      scaleFactor: 1.5,
      cssWidth: 500,
      cssHeight: 300,
    };
    expect(dropPositionToCss({ x: 150, y: 300 }, view)).toEqual({ x: 50, y: 100 });
  });

  it("leaves the position as it is when the page has no width yet", () => {
    const view = {
      windows: false,
      physicalWidth: 1600,
      physicalHeight: 1200,
      scaleFactor: 2,
      cssWidth: 0,
      cssHeight: 0,
    };
    expect(dropPositionToCss({ x: 100, y: 50 }, view)).toEqual({ x: 100, y: 50 });
  });

  it("leaves out the strip of the webview hidden under the title bar on macOS", () => {
    // the webview is 628 points high, the page shows 600 of them: 28 points lie under the title bar
    const view = {
      windows: false,
      physicalWidth: 1600,
      physicalHeight: 1256,
      scaleFactor: 2,
      cssWidth: 800,
      cssHeight: 600,
    };
    expect(dropPositionToCss({ x: 100, y: 78 }, view)).toEqual({ x: 100, y: 50 });
  });

  it("leaves out the hidden strip when zoomed in", () => {
    // zoomed to 200 %: the 600 visible points show 300 CSS pixels below the 28 hidden points
    const view = {
      windows: false,
      physicalWidth: 1600,
      physicalHeight: 1256,
      scaleFactor: 2,
      cssWidth: 400,
      cssHeight: 300,
    };
    expect(dropPositionToCss({ x: 100, y: 128 }, view)).toEqual({ x: 50, y: 50 });
  });
});
