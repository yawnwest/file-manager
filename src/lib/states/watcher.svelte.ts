import { Channel, invoke } from "@tauri-apps/api/core";
import { exists, mkdir, readDir, remove, rename, stat, watch } from "@tauri-apps/plugin-fs";
import type { UnwatchFn, WatchEventKind } from "@tauri-apps/plugin-fs";
import { isSystemFile, isVideoPath } from "../constants";
import { errMsg } from "../utils/errors";
import { expandHome } from "../utils/home";
import { pathExists } from "../utils/fs";
import { volumeRoot } from "../utils/volume-root";
import type { JobProgress } from "../utils/progress";
import { home } from "./home.svelte";
import { interruptedMove, partialName } from "./watcher-moves";
import { WatcherSettingsStore, type FolderStore } from "./watcher-settings";
import { SvelteMap, SvelteSet } from "svelte/reactivity";

export type Operation = "rotate_left" | "rotate_right" | "fix";

export interface LogEntry {
  id: number;
  filename: string;
  filePath: string;
  operation: Operation;
  /** moving: a dropped video on its way into the operation folder, still at `filePath` (see moveIntoFolder) */
  status: "moving" | "queued" | "processing" | "done" | "error";
  /** How far ffmpeg got, while processing */
  progress?: JobProgress;
  message?: string;
}

export const SUBFOLDERS: Operation[] = ["rotate_left", "rotate_right", "fix"];
/** ffmpeg writes here first; named for the app so that clearing it never hits a user's own tmp folder */
const TMP_DIR = ".fm-tmp";
/** Result of `process_video` (watcher/mod.rs) */
interface ProcessResult {
  /** For the log, e.g. that the input could not be deleted */
  warning: string | null;
  /** The input was replaced or changed while processed: the backend kept it, and it still needs processing */
  requeue: boolean;
}
const WORK_FOLDERS: string[] = [...SUBFOLDERS, "output", TMP_DIR];
/** How often a missing folder is looked for, and a watched one checked to be still there */
const RECHECK_MS = 3000;

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/");
}

/**
 * Identifies a file by operation folder and name. The startup scan sees the path as typed (/tmp/...), watch
 * events report it canonically (/private/tmp/...), so full paths cannot be compared. The operation folders are
 * watched non-recursively, so folder and name are unique.
 */
function fileKey(operation: Operation, filename: string): string {
  return `${operation}/${filename}`;
}

/**
 * Whether an event may mean that an entry was created, removed or renamed. Access and content or metadata
 * changes (e.g. a folder's mtime when files inside change) cannot, and must not rescan an operation folder:
 * that would queue the videos that failed again and again.
 */
function mayReplaceEntry(type: WatchEventKind): boolean {
  if (typeof type === "string") return true;
  if ("access" in type) return false;
  if ("modify" in type) return type.modify.kind !== "data" && type.modify.kind !== "metadata";
  return true;
}

export class Watcher {
  /** The folder field's text as typed (a bound input must get back exactly what it set) */
  path = $state("");
  /** `path` with `~` resolved and without trailing slashes: the folder the operations work in */
  readonly dir = $derived(expandHome(this.path, home.dir).replace(/\/+$/, ""));
  private _pathError = $state("");
  readonly pathIsValid = $derived(!this._pathError);
  ffmpegError = $state("");
  private _watching = $state(false);
  readonly watching = $derived(this._watching);
  private _waitingForFolder = $state(false);
  /** The folder is missing (e.g. a drive that is not connected); watching starts once it is there */
  readonly waitingForFolder = $derived(this._waitingForFolder);

  log: LogEntry[] = $state([]);

  private _nextId = 0;
  private _running = false;
  private _currentEntry: LogEntry | null = null;
  /**
   * Backend job id of the running `process_video` call, still being requested while it is a pending promise.
   * The backend hands out the ids, so they never repeat while the app runs, not even after a reload of the
   * window, which restarts this class while jobs of the previous page may still run.
   */
  private _currentJobId: Promise<number> | null = null;
  private _queue: LogEntry[] = [];
  /** Keys (see fileKey) of files queued or being processed, and of files waiting to be fully written */
  private _processing = new SvelteSet<string>();
  private _waiting = new SvelteSet<string>();
  /** Dropped files being moved into an operation folder, as dropped */
  private _moving = new SvelteSet<string>();
  /** partial files (full paths) of the moves running now, which _finishInterruptedMoves must not touch */
  private _partials = new SvelteSet<string>();
  private _unwatchBase: UnwatchFn | null = null;
  private _unwatchOps = new SvelteMap<Operation, UnwatchFn>();
  /** The applied folder; `path` is only the input text until `apply()` takes it over. */
  private _activePath = "";
  private _generation = 0;
  /** `dir` at the last apply(); null before the first */
  private _appliedDir: string | null = null;

  readonly cleanup: () => void;
  /**
   * Jobs still running in the backend belong to a previous page (a reload, or a module swapped during development);
   * they are cancelled before this watcher starts its first job, so two ffmpeg never write the same file.
   */
  private readonly _previousJobsStopped: Promise<void>;

  get pathError() {
    return this._pathError;
  }

  constructor(private readonly _store: FolderStore = new WatcherSettingsStore()) {
    this.cleanup = () => {
      void this.cancelCurrent();
      this._generation++;
      this._stopWatching();
    };
    this._previousJobsStopped = invoke("cancel_all_videos").then(
      () => {},
      (e: unknown) => console.error(e),
    );
  }

  /**
   * Starts watching the folder in `path` (or stops, when it is empty). Called on an explicit action only (Enter,
   * leaving the field, the Open dialog): watching creates working folders, so every intermediate path the user
   * types must not be watched.
   */
  async apply() {
    await this._applyPathChange().catch(() => {});
  }

  /**
   * Applies the path typed into the field, on Enter and when leaving the field. Starting over would cancel the
   * running job and clear the log, so a path that is already being watched (or started, or waited for) is not
   * applied again; after a failed attempt (folder not found, no ffmpeg) it is, so Enter tries again.
   */
  async submit() {
    const failed = (this._pathError !== "" && !this._waitingForFolder) || this.ffmpegError !== "";
    if (this.dir === this._appliedDir && !failed) return;
    await this.apply();
  }

  /** Starts watching the folder saved at the last run, unless a folder was typed in the meantime. */
  async restore() {
    const folder = await this._store.loadFolder();
    if (!folder || this.path) return;
    this.path = folder;
    await this.apply();
  }

  /** Remembers the folder for the next run; the watcher works on without it if that fails. */
  private _saveFolder(folder: string) {
    this._store.saveFolder(folder).catch((e: unknown) => console.error("Could not save the watched folder:", e));
  }

  private async _applyPathChange() {
    const gen = ++this._generation;
    this._stopAll({ keepFinished: false });
    this.ffmpegError = "";
    this._waitingForFolder = false;

    const path = this.dir;
    this._appliedDir = path;
    if (!path) {
      this._pathError = "";
      this._saveFolder("");
      return;
    }
    await this._connect(path, gen);
  }

  /**
   * Starts watching `path` when it is a folder. While the drive it is on is not connected, it is looked for again
   * every few seconds; a folder missing on a drive that is there (or on the system disk) is reported as not found.
   * Once watching, it is checked that the folder is still there.
   */
  private async _connect(path: string, gen: number) {
    try {
      const info = await stat(path);
      if (gen !== this._generation) return;
      if (!info.isDirectory) {
        this._pathError = "Path is not a directory";
        return;
      }
    } catch (e) {
      const driveMissing = await this._isDriveMissing(path);
      if (gen !== this._generation) return;
      if (!driveMissing) {
        // on a drive that is there (or the system disk) a missing folder will not appear by itself: a typo
        this._pathError = (await exists(path).catch(() => false)) ? errMsg(e) : "Folder not found";
        this._waitingForFolder = false;
        return;
      }
      this._pathError = errMsg(e);
      this._waitingForFolder = true;
      this._recheck(path, gen);
      return;
    }
    this._pathError = "";
    this._waitingForFolder = false;
    try {
      await this._startWatching(path, gen);
    } catch (e) {
      if (gen !== this._generation) return;
      this._pathError = errMsg(e);
      return;
    }
    if (gen !== this._generation || !this._watching) return;
    this._saveFolder(path);
    this._recheck(path, gen);
  }

  /** Whether `path` is on a removable or network drive that is not connected now. */
  private async _isDriveMissing(path: string): Promise<boolean> {
    const root = volumeRoot(path);
    return root !== null && !(await exists(root).catch(() => false));
  }

  /** Waiting: looks for the folder again. Watching: checks that it is still there (a drive can be ejected). */
  private _recheck(path: string, gen: number) {
    setTimeout(() => {
      if (gen !== this._generation) return;
      if (!this._watching) {
        void this._connect(path, gen).catch(() => {});
        return;
      }
      void exists(this._activePath)
        .catch(() => false)
        .then((present) => {
          if (gen !== this._generation) return;
          if (present) this._recheck(path, gen);
          else this._folderLost(path);
        });
    }, RECHECK_MS);
  }

  /**
   * The watched folder is gone. Stops watching and processing, and waits for the folder to come back; the
   * videos still in its operation folders are then found again, so only finished entries stay in the log.
   */
  private _folderLost(path: string) {
    const gen = ++this._generation;
    this._stopAll({ keepFinished: true });
    this._pathError = "Folder not available";
    this._waitingForFolder = true;
    this._recheck(path, gen);
  }

  /**
   * Stops watching and processing: cancels the running job and forgets the queued and pending files. The log
   * keeps the finished entries if asked to, and loses the others.
   */
  private _stopAll({ keepFinished }: { keepFinished: boolean }) {
    void this.cancelCurrent();
    this._stopWatching();
    this.log = keepFinished ? this.log.filter((e) => e.status === "done" || e.status === "error") : [];
    this._queue = [];
    this._processing.clear();
    this._waiting.clear();
  }

  /** Empties the app's own working folder; never touches folders the app did not create. */
  private async _clearTmp(basePath: string) {
    const tmpDir = `${basePath}/${TMP_DIR}`;
    if (!(await exists(tmpDir))) return;
    const entries = await readDir(tmpDir);
    const activeTmpName = this._currentEntry ? `${this._currentEntry.operation}_${this._currentEntry.filename}` : null;
    await Promise.allSettled(entries.filter((e) => e.name !== activeTmpName).map((e) => remove(`${tmpDir}/${e.name}`)));
  }

  private async _startWatching(path: string, gen: number) {
    try {
      await invoke("check_ffmpeg");
    } catch (e) {
      if (gen !== this._generation) return;
      this.ffmpegError = errMsg(e);
      return;
    }
    if (gen !== this._generation) return;
    this.ffmpegError = "";

    const base = normalizePath(path);
    this._activePath = base;

    await this._ensureSubfolders();
    if (gen !== this._generation) return;

    await this._clearTmp(base);
    if (gen !== this._generation) return;

    await this._finishInterruptedMoves(base);
    if (gen !== this._generation) return;

    for (const op of SUBFOLDERS) {
      await this._scanOperation(base, op, gen);
      if (gen !== this._generation) return;
    }

    // Event paths are canonical (e.g. /private/tmp for /tmp), so they are never compared with `base`.
    const unwatchBase = await watch(base, (event) => {
      if (!mayReplaceEntry(event.type)) return;
      for (const rawPath of event.paths) {
        void this._onBaseEvent(rawPath, gen).catch(() => {});
      }
    });
    if (gen !== this._generation) {
      unwatchBase();
      return;
    }
    this._unwatchBase = unwatchBase;
    await Promise.all(SUBFOLDERS.map((op) => this._watchOperation(base, op, gen)));
    if (gen !== this._generation) return;
    this._watching = true;
  }

  /**
   * Cleans up after moves into the operation folders that the app did not finish (crash, force quit): a video
   * that only lacks its name gets it, unless a file of that name exists, and a cut-off copy is removed.
   */
  private async _finishInterruptedMoves(base: string) {
    for (const op of SUBFOLDERS) {
      const folder = `${base}/${op}`;
      const entries = await readDir(folder).catch(() => []);
      for (const entry of entries) {
        const leftover = interruptedMove(entry.name);
        if (!leftover || !entry.isFile) continue;
        const path = `${folder}/${entry.name}`;
        if (this._partials.has(leftover.kind === "partial" ? path : `${folder}/${leftover.partial}`)) continue;
        try {
          if (leftover.kind === "copy") await remove(path);
          else if (!(await pathExists(`${folder}/${leftover.target}`)))
            await rename(path, `${folder}/${leftover.target}`);
        } catch {
          // left for the next start
        }
      }
    }
  }

  private async _scanOperation(base: string, op: Operation, gen: number) {
    const entries = await readDir(`${base}/${op}`);
    if (gen !== this._generation) return;
    for (const entry of entries) {
      void this._onFileCreated(`${base}/${op}/${entry.name}`, op, gen).catch(() => {});
    }
  }

  /**
   * One watcher per operation folder: the operation comes from the folder being watched, not from the event
   * path's parent name, so a video dropped into a base folder that is itself named "fix" is ignored. Replaces
   * the folder's previous watcher, which (on Linux and Windows) stays on a folder that was deleted or moved away.
   */
  private async _watchOperation(base: string, op: Operation, gen: number) {
    const unwatch = await watch(`${base}/${op}`, (event) => {
      for (const rawPath of event.paths) {
        void this._onWatchEvent(rawPath, op, gen).catch(() => {});
      }
    });
    if (gen !== this._generation) {
      unwatch();
      return;
    }
    // the old watcher stops only now, so no event falls between the two
    this._unwatchOps.get(op)?.();
    this._unwatchOps.set(op, unwatch);
  }

  private _stopWatching() {
    this._unwatchBase?.();
    this._unwatchBase = null;
    for (const unwatch of this._unwatchOps.values()) unwatch();
    this._unwatchOps.clear();
    this._watching = false;
    if (this._activePath) void this._clearTmp(this._activePath).catch(() => {});
    this._activePath = "";
  }

  private async _ensureSubfolders() {
    const base = this._activePath;
    // never create the watched folder itself: where a drive was ejected, that would put a stray empty folder
    if (!base || !(await exists(base))) return;
    for (const folder of WORK_FOLDERS) {
      const folderPath = `${base}/${folder}`;
      if (!(await exists(folderPath))) {
        await mkdir(folderPath);
      }
    }
  }

  /**
   * Recreates the working folders when one of them is removed or renamed. An operation folder that was
   * recreated, or replaced by one moved in, is watched again and scanned for the videos already in it.
   */
  private async _onBaseEvent(rawPath: string, gen: number) {
    if (gen !== this._generation) return;
    const name = normalizePath(rawPath).split("/").pop() ?? "";
    if (!WORK_FOLDERS.includes(name)) return;
    await this._ensureSubfolders();
    const op = SUBFOLDERS.find((o) => o === name);
    const base = this._activePath;
    if (!op || !base || gen !== this._generation) return;
    await this._watchOperation(base, op, gen);
    await this._scanOperation(base, op, gen);
  }

  private async _onWatchEvent(rawPath: string, operation: Operation, gen: number) {
    if (gen !== this._generation) return;
    const filePath = normalizePath(rawPath);
    const key = fileKey(operation, filePath.split("/").pop() ?? "");

    const queuedIdx = this._queue.findIndex((e) => fileKey(e.operation, e.filename) === key);
    if (queuedIdx !== -1) {
      try {
        const info = await stat(filePath);
        if (!info.isFile) throw new Error();
      } catch {
        const [removed] = this._queue.splice(queuedIdx, 1);
        this._processing.delete(key);
        this.log = this.log.filter((e) => e !== removed);
        return;
      }
    }
    void this._onFileCreated(filePath, operation, gen).catch(() => {});
  }

  /**
   * Waits until neither size nor modification time change between polls. Size alone is not enough: downloaders
   * that preallocate the file set its final size first and fill it in afterwards.
   */
  private async _waitUntilStable(filePath: string): Promise<void> {
    let stableCount = 0;
    let last = "";
    while (stableCount < 2) {
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
      const info = await stat(filePath);
      if (!info.isFile) throw new Error("Not a file");
      const current = `${info.size}:${info.mtime?.getTime() ?? ""}`;
      if (current === last) {
        stableCount++;
      } else {
        stableCount = 0;
        last = current;
      }
    }
  }

  private async _onFileCreated(rawPath: string, operation: Operation, gen: number) {
    if (gen !== this._generation) return;
    const filePath = normalizePath(rawPath);
    const filename = filePath.split("/").pop() ?? "";
    const key = fileKey(operation, filename);
    if (this._processing.has(key)) return;
    if (this._waiting.has(key)) return;

    if (isSystemFile(filename)) return;
    if (!isVideoPath(filename)) return;

    try {
      const info = await stat(filePath);
      if (!info.isFile) return;
    } catch {
      return;
    }

    this._waiting.add(key);
    try {
      await this._waitUntilStable(filePath);
    } catch {
      this._waiting.delete(key);
      return;
    }
    this._waiting.delete(key);

    if (gen !== this._generation) return;

    await this._enqueue(filePath, filename, operation);
  }

  private async _enqueue(filePath: string, filename: string, operation: Operation) {
    const key = fileKey(operation, filename);
    if (this._processing.has(key)) return;
    this._processing.add(key);

    this.log.unshift({
      id: this._nextId++,
      filename,
      filePath,
      operation,
      status: "queued",
    });
    const entry = this.log[0];
    this._queue.push(entry);

    if (!this._running) void this._runNext().catch(() => {});
  }

  private async _runNext() {
    this._running = true;
    await this._previousJobsStopped;
    const entry = this._queue.shift();
    if (!entry) {
      this._running = false;
      this._currentEntry = null;
      return;
    }
    this._currentEntry = entry;
    const jobId = invoke<number>("new_video_job");
    this._currentJobId = jobId;
    entry.status = "processing";
    entry.progress = undefined;
    const startedAt = Date.now();
    const onProgress = new Channel<{ processed: number; total: number | null }>();
    onProgress.onmessage = ({ processed, total }) => {
      if (entry.status === "processing") entry.progress = { processed, total, startedAt };
    };

    const gen = this._generation;
    let requeue = false;
    try {
      const base = this._activePath;
      const result = await invoke<ProcessResult>("process_video", {
        jobId: await jobId,
        input: entry.filePath,
        operation: entry.operation,
        tmpDir: `${base}/${TMP_DIR}`,
        outputDir: `${base}/output`,
        onProgress,
      });
      entry.status = "done";
      if (result.warning) entry.message = result.warning;
      requeue = result.requeue;
    } catch (e) {
      entry.status = "error";
      entry.message = errMsg(e);
    } finally {
      // After a folder change the guard keys belong to the new folder's files (the same name may be queued there)
      if (gen === this._generation) this._processing.delete(fileKey(entry.operation, entry.filename));
      this._currentEntry = null;
      this._currentJobId = null;
    }
    // A new file took the input's place while it was processed; the backend kept it, so it still needs processing.
    if (requeue) void this._onFileCreated(entry.filePath, entry.operation, gen).catch(() => {});

    void this._runNext().catch(() => {});
  }

  /**
   * Shows the watched folder, or one of its working folders, in Finder, Explorer or the file manager. Uses the
   * applied folder, not the text being typed; does nothing while not watching.
   */
  async openFolder(subfolder?: Operation | "output") {
    const base = this._activePath;
    if (!base) return;
    await invoke("open_folder", { path: subfolder ? `${base}/${subfolder}` : base });
  }

  /**
   * Puts dropped videos into an operation folder, where the watcher picks them up: moved from the same drive,
   * copied from another one (the original stays), as Finder and Explorer do. Never overwrites a file there; skips
   * anything that is not a video file. Does nothing while not watching.
   *
   * A copy from another drive can take minutes onto a slow USB stick. The file goes to a hidden
   * `.<name>.fm-part` the watcher ignores and is renamed once complete, so a half-copied video is never processed
   * (a pause in writing would look like a finished file). A move the app could not finish is cleaned up at the next
   * start (see _finishInterruptedMoves).
   * @returns the files that were not added, with the reason
   */
  async moveIntoFolder(paths: string[], operation: Operation): Promise<{ path: string; message: string }[]> {
    const base = this._activePath;
    if (!base) return [];
    const failed: { path: string; message: string }[] = [];
    for (const path of paths) {
      const name = normalizePath(path).split("/").pop() ?? "";
      const folder = `${base}/${operation}`;
      const target = `${folder}/${name}`;
      const partial = `${folder}/${partialName(name)}`;
      try {
        if (!isVideoPath(name)) throw new Error("Not a video");
        if (this._moving.has(path)) throw new Error("Is already being moved");
        if (!(await stat(path)).isFile) throw new Error("Not a file");
        if (await pathExists(target)) throw new Error(`Already exists in ${operation}/`);
        this._moving.add(path);
        this._partials.add(partial);
        // a move onto another drive is a copy that can take minutes: show it right away
        const id = this._nextId++;
        this.log.unshift({ id, filename: name, filePath: path, operation, status: "moving" });
        try {
          // like Finder and Explorer: moved within a drive, copied from another drive (the original stays there)
          const transfer = await invoke<"moved" | "copied">("move_or_copy_file", { from: path, to: partial });
          if (await pathExists(target)) {
            // a file of the same name turned up meanwhile: never overwrite it, undo instead
            if (transfer === "copied") await remove(partial);
            else await invoke("move_file", { from: partial, to: path });
            throw new Error(`Already exists in ${operation}/`);
          }
          await rename(partial, target);
        } finally {
          this._moving.delete(path);
          this._partials.delete(partial);
          // from here on the watcher lists the file itself, once it sees it in the operation folder
          this.log = this.log.filter((e) => e.id !== id);
        }
      } catch (e) {
        failed.push({ path, message: errMsg(e) });
      }
    }
    return failed;
  }

  async cancelCurrent() {
    const job = this._currentJobId;
    if (!this._running || job === null) return;
    const jobId = await job.catch(() => null);
    if (jobId === null) return;
    // The backend remembers the cancel even before process_video or ffmpeg runs and then rejects process_video
    // with "Cancelled"
    await invoke("cancel_video", { jobId }).catch(() => {});
  }

  clearFinished() {
    this.log = this.log.filter((e) => e.status === "moving" || e.status === "queued" || e.status === "processing");
  }

  async retry(entry: LogEntry) {
    if (entry.status !== "error") return;
    const key = fileKey(entry.operation, entry.filename);
    if (this._processing.has(key)) return;
    this._processing.add(key);
    const isFile = await stat(entry.filePath).then(
      (info) => info.isFile,
      () => false,
    );
    if (!isFile) {
      this._processing.delete(key);
      entry.message = "File no longer exists";
      return;
    }
    entry.status = "queued";
    entry.message = undefined;
    this._queue.push(entry);
    if (!this._running) void this._runNext().catch(() => {});
  }
}
