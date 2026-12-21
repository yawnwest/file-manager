import { describe, expect, it, vi } from "vitest";
import { ChipDrop, failedMovesReport } from "./chip-drop.svelte";
import type { Operation } from "./watcher.svelte";

/** Chips by x position: rotate_left at x < 100, fix at 100 ≤ x < 200, nothing beyond */
function setup(failed: { path: string; message: string }[] = []) {
  const deps = {
    measure: vi.fn(async () => {}),
    chipAt: vi.fn(({ x }: { x: number; y: number }): Operation | null =>
      x < 100 ? "rotate_left" : x < 200 ? "fix" : null,
    ),
    move: vi.fn(async () => failed),
    report: vi.fn(async () => {}),
  };
  return { deps, drop: new ChipDrop(deps) };
}

const at = (x: number) => ({ x, y: 10 });

describe("ChipDrop", () => {
  it("measures the view when files enter the window", async () => {
    const { deps, drop } = setup();
    await drop.handle({ type: "enter", paths: ["/a.mp4"], position: at(500) });
    expect(deps.measure).toHaveBeenCalledOnce();
    expect(drop.dragging).toBe(true);
    expect(drop.dropTarget).toBe(null);
  });

  it("marks the chip under the files while they are dragged", async () => {
    const { drop } = setup();
    await drop.handle({ type: "enter", paths: ["/a.mp4"], position: at(500) });
    await drop.handle({ type: "over", position: at(150) });
    expect(drop.dropTarget).toBe("fix");
    await drop.handle({ type: "over", position: at(50) });
    expect(drop.dropTarget).toBe("rotate_left");
    await drop.handle({ type: "over", position: at(500) });
    expect(drop.dropTarget).toBe(null);
  });

  it("forgets the drag when the files leave the window", async () => {
    const { drop } = setup();
    await drop.handle({ type: "over", position: at(150) });
    await drop.handle({ type: "leave" });
    expect(drop.dragging).toBe(false);
    expect(drop.dropTarget).toBe(null);
  });

  it("moves the dropped files into the folder of the chip", async () => {
    const { deps, drop } = setup();
    await drop.handle({ type: "drop", paths: ["/a.mp4", "/b.mov"], position: at(150) });
    expect(deps.move).toHaveBeenCalledWith(["/a.mp4", "/b.mov"], "fix");
    expect(deps.report).not.toHaveBeenCalled();
    expect(drop.dragging).toBe(false);
    expect(drop.dropTarget).toBe(null);
  });

  it("ignores files dropped next to the chips", async () => {
    const { deps, drop } = setup();
    await drop.handle({ type: "drop", paths: ["/a.mp4"], position: at(500) });
    expect(deps.move).not.toHaveBeenCalled();
    expect(drop.dragging).toBe(false);
  });

  it("reports a drop whose files macOS could not find", async () => {
    // the Finder passes a file reference; for a file that is gone by then, Tauri gets no path at all
    const { deps, drop } = setup();
    await drop.handle({ type: "drop", paths: [], position: at(150) });
    expect(deps.move).not.toHaveBeenCalled();
    expect(deps.report).toHaveBeenCalledWith(
      "File not found",
      "The dropped file could not be found. It may have been moved or deleted already.",
    );
  });

  it("reports the files that were not moved", async () => {
    const { deps, drop } = setup([{ path: "/drop/notes.txt", message: "Not a video" }]);
    await drop.handle({ type: "drop", paths: ["/drop/notes.txt"], position: at(50) });
    expect(deps.report).toHaveBeenCalledWith("1 file was not moved", "notes.txt: Not a video");
  });
});

describe("failedMovesReport", () => {
  it("names each file without its folder, also for Windows paths", () => {
    expect(
      failedMovesReport([
        { path: "/drop/a.mp4", message: "Already exists in fix/" },
        { path: "C:\\drop\\b.txt", message: "Not a video" },
      ]),
    ).toEqual({ title: "2 files were not moved", text: "a.mp4: Already exists in fix/\nb.txt: Not a video" });
  });
});
