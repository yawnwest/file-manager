import type { Operation } from "./watcher.svelte";

type Position = { x: number; y: number };
type FailedMove = { path: string; message: string };

/** What ChipDrop needs of Tauri's `DragDropEvent` (whose positions are `PhysicalPosition`s) */
export type ChipDropEvent =
  | { type: "enter"; paths: string[]; position: Position }
  | { type: "over"; position: Position }
  | { type: "drop"; paths: string[]; position: Position }
  | { type: "leave" };

export interface ChipDropDeps {
  /** Measures the view when a drag enters the window; `chipAt` converts positions with it */
  measure(): Promise<void>;
  /** The operation chip at a drag-and-drop position; null where files cannot be dropped */
  chipAt(position: Position): Operation | null;
  /** Moves or copies the dropped files into the operation folder; returns those that were not added */
  move(paths: string[], operation: Operation): Promise<FailedMove[]>;
  /** Shows the files that were not added */
  report(title: string, text: string): Promise<void>;
}

/** Title and text listing the files that were not added, each by its name and the reason */
export function failedMovesReport(failed: FailedMove[]): { title: string; text: string } {
  return {
    title: failed.length === 1 ? "1 file was not added" : `${failed.length} files were not added`,
    text: failed.map((f) => `${f.path.split(/[\\/]/).pop()}: ${f.message}`).join("\n"),
  };
}

/** Files dragged from Finder or Explorer onto the watcher's operation chips */
export class ChipDrop {
  /** Files are dragged over the window; the operation chips then show that they take them */
  dragging = $state(false);
  /** The operation chip the files would be dropped onto */
  dropTarget: Operation | null = $state(null);

  constructor(private readonly _deps: ChipDropDeps) {}

  async handle(event: ChipDropEvent) {
    if (event.type === "leave") {
      this.dragging = false;
      this.dropTarget = null;
      return;
    }
    if (event.type === "enter") await this._deps.measure().catch(() => {});
    const operation = this._deps.chipAt(event.position);
    if (event.type !== "drop") {
      this.dragging = true;
      this.dropTarget = operation;
      return;
    }
    this.dragging = false;
    this.dropTarget = null;
    if (!operation) return;
    if (event.paths.length === 0) {
      // the Finder passes a file reference, which macOS cannot turn into a path for a file that is gone by then
      await this._deps.report(
        "File not found",
        "The dropped file could not be found. It may have been moved or deleted already.",
      );
      return;
    }
    const failed = await this._deps.move(event.paths, operation);
    if (failed.length === 0) return;
    const { title, text } = failedMovesReport(failed);
    await this._deps.report(title, text);
  }
}
