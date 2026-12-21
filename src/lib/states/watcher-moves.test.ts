import { describe, expect, it } from "vitest";
import { interruptedMove, partialName } from "./watcher-moves";

describe("partialName", () => {
  it("hides the file and marks it as partial", () => expect(partialName("clip.mp4")).toBe(".clip.mp4.fm-part"));
});

describe("interruptedMove", () => {
  it("finds a moved video that did not get its name yet", () =>
    expect(interruptedMove(".clip.mp4.fm-part")).toEqual({ kind: "partial", target: "clip.mp4" }));

  it("finds a cut-off copy of the backend", () =>
    expect(interruptedMove("..clip.mp4.fm-part.fm-copy")).toEqual({ kind: "copy", partial: ".clip.mp4.fm-part" }));

  it("leaves other files alone", () => {
    expect(interruptedMove("clip.mp4")).toBeNull();
    expect(interruptedMove(".fm-part")).toBeNull();
    expect(interruptedMove("clip.mp4.fm-part")).toBeNull();
    expect(interruptedMove(".notes.fm-copy")).toBeNull();
  });
});
