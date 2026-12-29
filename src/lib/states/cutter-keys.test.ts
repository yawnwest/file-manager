// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { cutterKey, VIDEO_FIELD_ID } from "./cutter-keys";

function press(key: string, options: KeyboardEventInit & { on?: HTMLElement; playable?: boolean } = {}) {
  const { on = document.body, playable = true, ...init } = options;
  let result: ReturnType<typeof cutterKey> = null;
  const listener = (event: KeyboardEvent) => (result = cutterKey(event, playable));
  on.addEventListener("keydown", listener);
  on.dispatchEvent(new KeyboardEvent("keydown", { key, ...init }));
  on.removeEventListener("keydown", listener);
  return result;
}

describe("cutterKey", () => {
  it.each([
    ["i", { type: "setStart" }],
    ["O", { type: "setEnd" }],
    ["n", { type: "addSegment" }],
    [" ", { type: "togglePlay" }],
    ["ArrowRight", { type: "seek", by: 1 }],
    ["ArrowLeft", { type: "seek", by: -1 }],
    ["x", null],
  ])("maps %j", (key, action) => {
    expect(press(key)).toEqual(action);
  });

  it("seeks further with Shift", () => {
    expect(press("ArrowRight", { shiftKey: true })).toEqual({ type: "seek", by: 10 });
    expect(press("ArrowLeft", { shiftKey: true })).toEqual({ type: "seek", by: -10 });
  });

  it("leaves shortcuts of the app and the system alone", () => {
    expect(press("n", { metaKey: true })).toBeNull();
    expect(press("o", { ctrlKey: true })).toBeNull();
    expect(press("i", { altKey: true })).toBeNull();
  });

  it("takes only the letters in a time field", () => {
    const on = document.createElement("input");
    expect(press("i", { on })).toEqual({ type: "setStart" });
    expect(press("n", { on })).toEqual({ type: "addSegment" });
    expect(press("ArrowLeft", { on })).toBeNull();
    expect(press(" ", { on })).toBeNull();
  });

  it("takes nothing in the path field", () => {
    const on = document.createElement("input");
    on.id = VIDEO_FIELD_ID;
    for (const key of ["i", "o", "n", " ", "ArrowLeft"]) expect(press(key, { on })).toBeNull();
  });

  it("leaves Space and arrows to buttons and the player", () => {
    for (const tag of ["button", "video"]) {
      const on = document.createElement(tag);
      expect(press(" ", { on })).toBeNull();
      expect(press("ArrowRight", { on })).toBeNull();
    }
  });

  it("only adds segments without a player", () => {
    expect(press("n", { playable: false })).toEqual({ type: "addSegment" });
    for (const key of ["i", "o", " ", "ArrowLeft"]) expect(press(key, { playable: false })).toBeNull();
  });

  it("does not repeat a held letter, nor lets it be typed", () => {
    expect(press("n", { repeat: true })).toEqual({ type: "ignore" });
    expect(press("i", { repeat: true })).toEqual({ type: "ignore" });
    expect(press("ArrowRight", { repeat: true })).toEqual({ type: "seek", by: 1 });
  });
});
