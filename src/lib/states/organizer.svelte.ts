import { isVideoPath, SYSTEM_FILES } from "../constants";
import { errMsg } from "../utils/errors";
import { pathExists } from "../utils/fs";
import { readDir, rename, stat } from "@tauri-apps/plugin-fs";
import type { DirEntry } from "@tauri-apps/plugin-fs";
import { invoke } from "@tauri-apps/api/core";
import safeRegex from "safe-regex2";
import { SvelteMap, SvelteSet } from "svelte/reactivity";
import { compileGlob, isEmptyAfterDeletion, isEntryEmpty, isOrphanFile, matchesFilters } from "./organizer-filters";
import {
  computeNewName,
  formatDuration,
  groupByDepthDeepestFirst,
  sourcesNeedingTempName,
  tempRenamePath,
} from "./organizer-rename";
import { defaultFilters, defaultRenameConfig, type Profile, type ProfileSection } from "./organizer-profiles";
import type { Action, Entry, FilterConfig, MoveConfig, RenameConfig, ScanConfig, State } from "./organizer-types";
import { createLimiter } from "../utils/limit";

export type { EntryStatus } from "./organizer-types";
export type { Action, Entry, FilterConfig, MoveConfig, RenameConfig, ScanConfig, State };

const DEBOUNCE_MS = 300;

function lowerSplit(name: string): [base: string, ext: string] {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? [name.slice(0, dot).toLowerCase(), name.slice(dot + 1).toLowerCase()] : [name.toLowerCase(), ""];
}

export class Organizer {
  // --- Path ---
  /** The folder field's text as typed (a bound input must get back exactly what it set) */
  path = $state("");
  /** `path` without trailing slashes: the folder the operations work in */
  readonly dir = $derived(this.path.replace(/\/+$/, ""));
  private _pathError = $state("");
  readonly pathIsValid = $derived(!this._pathError);

  // --- Scan & filter config ---
  scanConfig: ScanConfig = $state({ recursive: false });
  filters: FilterConfig = $state(defaultFilters());

  // --- Action ---
  /** The operation the action panel offers; Move never lists folders. */
  action: Action = $state("delete");

  // --- Operation state ---
  private _state: State = $state("idle");

  // --- Move config ---
  moveConfig: MoveConfig = $state({ targetPath: "" });
  private _moveTargetError = $state("");
  readonly moveTargetIsValid = $derived(!this._moveTargetError);

  // --- Rename config ---
  renameConfig: RenameConfig = $state(defaultRenameConfig());
  private readonly _renameRegexResult = $derived.by(() => {
    if (!this.renameConfig.matchPattern) return { regex: null, error: "" };
    try {
      const regex = new RegExp(this.renameConfig.matchPattern);
      if (!safeRegex(regex)) return { regex: null, error: "Pattern may cause performance issues" };
      return { regex, error: "" };
    } catch (e) {
      return { regex: null, error: errMsg(e) };
    }
  });
  readonly renamePatternError = $derived(this._renameRegexResult.error);
  private readonly _renameRegex = $derived(this._renameRegexResult.regex);

  // --- Entries ---
  private _entries: Entry[] = $state([]);
  private _durationCache = $state(new SvelteMap<string, string>());
  private _durationLoading = $state(0);
  // Both are replaced on every scan; requests still running from a previous folder write into their own (old) cache
  private _durationRequests = new SvelteMap<string, Promise<string>>();
  /**
   * Each length is read by an ffprobe process: with hundreds of videos listed, starting them all at once runs
   * into the open-files limit, and those lengths would then be missing.
   */
  private readonly _probeLimit = createLimiter(4);
  private _durationVersion = $state(0);
  readonly entryCount = $derived(this._entries.length);
  readonly activeCount = $derived(this._entries.filter((e) => !e.ignored).length);
  readonly durationLoading = $derived(this._durationLoading > 0);
  readonly durationVersion = $derived(this._durationVersion);
  readonly renameCount = $derived(
    this._entries.filter((e) => {
      if (e.ignored) return false;
      const duration = this._durationCache.get(e.path) ?? "";
      return computeNewName(e, this._renameRegex, this.renameConfig.renamePattern, duration) !== null;
    }).length,
  );

  // --- Scan progress ---
  private _scanned = $state(0);
  private _scanCount = 0;

  // --- Internal timers & request tracking ---
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  /** A rescan is scheduled (debounce) but has not started: the listed entries may be outdated. */
  private _scanPending = $state(false);
  private moveDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private requestId = 0;

  // --- Derived scan inputs ---
  private readonly _compiledPatterns = $derived({
    include: this.filters.includePatterns.map(compileGlob),
    exclude: this.filters.excludePatterns.map(compileGlob),
  });
  private readonly _scanConfig = $derived({
    path: this.dir,
    includePatterns: this.filters.includePatterns.join("\0"),
    excludePatterns: this.filters.excludePatterns.join("\0"),
    excludeFiles: this.filters.excludeFiles,
    excludeFolders: this.filters.excludeFolders,
    excludeSystemFiles: this.filters.excludeSystemFiles,
    recursive: this.scanConfig.recursive,
    isEmpty: this.filters.isEmpty,
    orphanCheck: this.filters.orphanCheck?.partnerExtensions.join("\0") ?? "",
  });

  readonly cleanup: () => void;

  get durationCache() {
    return this._durationCache;
  }

  private _isVideoEntry(entry: Entry): boolean {
    return entry.isFile && isVideoPath(entry.path);
  }

  private async _getVideoDuration(entry: Entry): Promise<string> {
    const existing = this._durationCache.get(entry.path);
    if (existing !== undefined) return existing;
    if (!this._isVideoEntry(entry)) return "";

    const requests = this._durationRequests;
    const pending = requests.get(entry.path);
    if (pending) return pending;

    const cache = this._durationCache;
    const fullPath = `${this.dir}/${entry.path}`;
    const promise = (async () => {
      this._durationLoading += 1;
      let formatted = "";
      try {
        const seconds = await this._probeLimit(() => invoke<number>("get_video_duration", { path: fullPath }));
        formatted = formatDuration(seconds);
      } catch {
        // unknown length: renaming with $<length> skips the entry
      } finally {
        this._durationLoading = Math.max(0, this._durationLoading - 1);
        requests.delete(entry.path);
      }
      cache.set(entry.path, formatted);
      if (cache === this._durationCache) this._durationVersion += 1;
      return formatted;
    })();

    requests.set(entry.path, promise);
    return promise;
  }

  previewName(entry: Entry, durationHint?: string): string | null {
    if (!this._renameRegex) return null;
    const durationPattern = this.renameConfig.renamePattern.includes("$<length>");
    if (durationPattern && !this._isVideoEntry(entry)) return null;

    let duration = durationHint ?? "";
    if (durationPattern) {
      if (!duration && this._durationCache.has(entry.path)) {
        duration = this._durationCache.get(entry.path) ?? "";
      }
    }
    return computeNewName(entry, this._renameRegex, this.renameConfig.renamePattern, duration);
  }

  async ensureDuration(entry: Entry): Promise<string> {
    return this._getVideoDuration(entry);
  }

  // --- Getters ---

  get state() {
    return this._state;
  }

  get pathError() {
    return this._pathError;
  }

  get moveTargetError() {
    return this._moveTargetError;
  }

  get renameRegex() {
    return this._renameRegex;
  }

  get entries() {
    return this._entries;
  }

  get scanned() {
    return this._scanned;
  }

  get isExecuting() {
    return this._state === "deleting" || this._state === "renaming" || this._state === "moving";
  }

  /** Operations may only run on a settled list: no scan running or scheduled, no other operation. */
  get canExecute() {
    return this._state === "idle" && !this._scanPending;
  }

  /** Same as `canExecute`, but also after an operation finished ("done"). */
  private get _settled() {
    return (this._state === "idle" || this._state === "done") && !this._scanPending;
  }

  // --- Constructor ---

  constructor() {
    this.cleanup = $effect.root(() => {
      $effect(() => {
        void this._scanConfig;
        this._scan();
      });
      $effect(() => {
        void this.moveConfig.targetPath;
        this._validateMoveTarget();
      });
      $effect(() => {
        if (this.action === "move") this.filters.excludeFolders = true;
      });
      $effect(() => {
        void this._entries;
        if (this.renameConfig.renamePattern.includes("$<length>")) {
          void this._preloadDurations();
        }
      });
    });
  }

  // --- Public methods ---

  /** The current settings as a profile named `name`, holding only `sections`. The folder is never part of it. */
  toProfile(name: string, sections: readonly ProfileSection[]): Profile {
    const profile: Profile = { name };
    if (sections.includes("filters")) {
      profile.filters = { ...$state.snapshot(this.filters), recursive: this.scanConfig.recursive };
    }
    if (sections.includes("action")) profile.action = this.action;
    if (sections.includes("move")) profile.move = $state.snapshot(this.moveConfig);
    if (sections.includes("rename")) profile.rename = $state.snapshot(this.renameConfig);
    return profile;
  }

  /** Sets the sections `profile` holds and leaves the others (and the folder) as they are. */
  applyProfile(profile: Profile) {
    if (this.isExecuting) return;
    if (profile.filters) {
      const { recursive, ...filters } = $state.snapshot(profile.filters);
      this.scanConfig.recursive = recursive;
      this.filters = filters;
    }
    if (profile.action) this.action = profile.action;
    if (profile.move) this.moveConfig = { ...profile.move };
    if (profile.rename) this.renameConfig = { ...profile.rename };
  }

  reload() {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    void this._runScan(++this.requestId);
  }

  async deleteAll() {
    if (!this._settled) return;
    this._state = "deleting";
    try {
      const eligibleEntries: Entry[] = [];
      const eligiblePaths = new SvelteSet<string>();
      const ignoredPaths = this._entries.filter((e) => e.ignored).map((e) => e.path);
      // Reverse order visits the contents of a folder before the folder itself
      for (const entry of [...this._entries].reverse()) {
        if (entry.ignored) continue;
        const fullPath = `${this.dir}/${entry.path}`;
        try {
          if (!(await pathExists(fullPath))) {
            entry.status = { ok: false, message: "Not found" };
            continue;
          }
          // Trashing the folder would take the ignored entry with it; its other entries are trashed one by one
          if (!entry.isFile && ignoredPaths.some((p) => p.startsWith(`${entry.path}/`))) {
            entry.status = { ok: false, message: "Contains ignored entries" };
            continue;
          }
          // Same for entries the exclude patterns hide from the list
          if (entry.containsExcluded) {
            entry.status = { ok: false, message: "Contains excluded entries" };
            continue;
          }
          if (this.filters.isEmpty && !(await this._isEmptyOrWillBe(entry, fullPath, eligiblePaths))) {
            entry.status = { ok: false, message: "Not empty" };
            continue;
          }
          eligibleEntries.push(entry);
          eligiblePaths.add(entry.path);
        } catch (e) {
          entry.status = { ok: false, message: errMsg(e) };
        }
      }

      const paths = eligibleEntries
        .filter(
          (entry, index, entries) =>
            !entries.some((other, otherIndex) => {
              if (index === otherIndex) return false;
              return entry.path.startsWith(`${other.path}/`);
            }),
        )
        .map((entry) => `${this.dir}/${entry.path}`);
      if (paths.length === 0) return;

      try {
        await invoke("move_to_trash", { paths });
        for (const entry of eligibleEntries) entry.status = { ok: true };
      } catch (e) {
        // The Trash reports one error for the whole batch, possibly after moving some of it:
        // whatever is gone from its place was trashed
        const message = errMsg(e);
        for (const entry of eligibleEntries) {
          const stillThere = await pathExists(`${this.dir}/${entry.path}`).catch(() => true);
          entry.status = stillThere ? { ok: false, message } : { ok: true };
        }
      }
    } finally {
      this._state = "done";
    }
  }

  async renameAll() {
    if (!this._settled || this.durationLoading) return;
    this._state = "renaming";
    try {
      const needsDuration = this.renameConfig.renamePattern.includes("$<length>");
      const durationByPath = new SvelteMap<string, string>();
      if (needsDuration) {
        await Promise.all(
          this._entries.map(async (entry) => {
            if (entry.ignored) return;
            if (!this._isVideoEntry(entry)) return;
            const duration = await this._getVideoDuration(entry);
            if (duration) {
              durationByPath.set(entry.path, duration);
            }
          }),
        );
      }

      const newPaths = new SvelteMap<Entry, string>();
      for (const entry of this._entries) {
        if (entry.ignored) continue;
        const duration = durationByPath.get(entry.path) ?? "";
        const newName = computeNewName(entry, this._renameRegex, this.renameConfig.renamePattern, duration);
        if (newName === null) continue;
        const dir = entry.path.includes("/") ? entry.path.slice(0, entry.path.lastIndexOf("/") + 1) : "";
        const newFullPath = `${this.dir}/${dir}${newName}`;
        if (newFullPath !== `${this.dir}/${entry.path}`) newPaths.set(entry, newFullPath);
      }

      const targetMap = new SvelteMap<string, Entry>();
      for (const [entry, newFullPath] of newPaths) {
        if (targetMap.has(newFullPath)) {
          entry.status = { ok: false, message: "Name conflict with another entry" };
          targetMap.get(newFullPath)!.status = { ok: false, message: "Name conflict with another entry" };
        } else {
          targetMap.set(newFullPath, entry);
        }
      }

      const pending = [...newPaths].filter(([entry]) => !entry.status);
      // Deepest entries first: renaming a folder before its contents would leave their old paths dangling.
      // A target always lies in its source's folder, so swaps and chains stay within one level.
      for (const level of groupByDepthDeepestFirst(pending, ([entry]) => entry.path)) {
        await this._renameLevel(level);
      }
    } finally {
      this._state = "done";
    }
  }

  async moveAll() {
    if (!this._settled) return;
    if (!this.moveTargetIsValid) return;
    this._state = "moving";
    try {
      try {
        const targetInfo = await stat(this.moveConfig.targetPath);
        if (!targetInfo.isDirectory) {
          this._moveTargetError = "Path is not a directory";
          return;
        }
      } catch (e) {
        this._moveTargetError = errMsg(e);
        return;
      }

      const targetMap = new SvelteMap<string, Entry>();
      for (const entry of this._entries) {
        if (entry.ignored || !entry.isFile) continue;
        const basename = entry.path.split("/").pop();
        if (!basename) continue;
        const newFullPath = `${this.moveConfig.targetPath}/${basename}`;
        if (targetMap.has(newFullPath)) {
          entry.status = { ok: false, message: "Name conflict with another entry" };
          targetMap.get(newFullPath)!.status = { ok: false, message: "Name conflict with another entry" };
        } else {
          targetMap.set(newFullPath, entry);
        }
      }

      for (const [newFullPath, entry] of targetMap) {
        if (entry.status) continue;
        const oldFullPath = `${this.dir}/${entry.path}`;
        try {
          if (!(await pathExists(oldFullPath))) {
            entry.status = { ok: false, message: "Not found" };
            continue;
          }
          if (await pathExists(newFullPath)) {
            entry.status = { ok: false, message: "Already exists" };
            continue;
          }
          // the backend falls back to copy + delete when the target is on another volume
          await invoke("move_file", { from: oldFullPath, to: newFullPath });
          entry.status = { ok: true };
        } catch (e) {
          entry.status = { ok: false, message: errMsg(e) };
        }
      }
    } finally {
      this._state = "done";
    }
  }

  // --- Private methods ---

  /** Renames entries of one folder depth in two phases, parking sources that another entry targets. */
  private async _renameLevel(pending: [Entry, string][]) {
    const needsTemp = sourcesNeedingTempName(pending.map(([entry, target]) => [`${this.dir}/${entry.path}`, target]));

    // Phase 1: check sources and park the ones another entry wants to take over (swaps, chains).
    const currentPaths = new SvelteMap<Entry, string>();
    for (const [entry] of pending) {
      const oldFullPath = `${this.dir}/${entry.path}`;
      try {
        if (!(await pathExists(oldFullPath))) {
          entry.status = { ok: false, message: "Not found" };
          continue;
        }
        if (needsTemp.has(oldFullPath)) {
          const tempPath = tempRenamePath(oldFullPath);
          await rename(oldFullPath, tempPath);
          currentPaths.set(entry, tempPath);
        } else {
          currentPaths.set(entry, oldFullPath);
        }
      } catch (e) {
        entry.status = { ok: false, message: errMsg(e) };
      }
    }

    // Phase 2: every target that belonged to a parked source is free now, so any existing target is a real clash.
    for (const [entry, newFullPath] of pending) {
      const currentPath = currentPaths.get(entry);
      if (currentPath === undefined) continue;
      const oldFullPath = `${this.dir}/${entry.path}`;
      try {
        if (await pathExists(newFullPath)) {
          entry.status = { ok: false, message: "Already exists" };
        } else {
          await rename(currentPath, newFullPath);
          entry.status = { ok: true };
          continue;
        }
      } catch (e) {
        entry.status = { ok: false, message: errMsg(e) };
      }
      if (currentPath !== oldFullPath) {
        await this._restoreParked(entry, currentPath, oldFullPath);
      }
    }
  }

  /**
   * Like the scan's "Is empty" check: a folder also counts as empty when everything left in it is about to be
   * deleted, so a folder holding only empty files goes to the Trash together with them.
   */
  private async _isEmptyOrWillBe(entry: Entry, fullPath: string, eligiblePaths: ReadonlySet<string>) {
    if (await isEntryEmpty(fullPath, entry.isFile)) return true;
    if (entry.isFile) return false;
    const children = await readDir(fullPath);
    return isEmptyAfterDeletion(
      entry.path,
      children.map((c) => c.name),
      eligiblePaths,
    );
  }

  /**
   * readDir does not follow symlinks, so a link is neither file nor directory. A link to a folder counts as a
   * folder (and is never scanned into); any other link, also a dangling one, counts as a file: deleting, moving
   * and renaming act on the link itself.
   */
  private async _resolveSymlink(entry: DirEntry, dirPath: string): Promise<DirEntry> {
    if (!entry.isSymlink) return entry;
    const target = await stat(`${dirPath}/${entry.name}`).catch(() => null);
    const isDirectory = target?.isDirectory ?? false;
    return { ...entry, isFile: !isDirectory, isDirectory };
  }

  /** Moves a file parked under a temporary name back to its original path after its rename failed. */
  private async _restoreParked(entry: Entry, tempPath: string, oldFullPath: string) {
    const reason = entry.status && !entry.status.ok ? entry.status.message : "Rename failed";
    try {
      if (!(await pathExists(oldFullPath))) {
        await rename(tempPath, oldFullPath);
        return;
      }
    } catch {
      // fall through and report where the file was left
    }
    const tempName = tempPath.slice(tempPath.lastIndexOf("/") + 1);
    entry.status = { ok: false, message: `${reason}; left as ${tempName}` };
  }

  private _compareEntryPaths(a: string, b: string): number {
    return a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
  }

  private _sortEntries(entries: Entry[]): Entry[] {
    return [...entries].sort((a, b) => this._compareEntryPaths(a.path, b.path));
  }

  private _validateMoveTarget() {
    if (this.moveDebounceTimer) clearTimeout(this.moveDebounceTimer);
    this.moveDebounceTimer = setTimeout(async () => {
      if (!this.moveConfig.targetPath) {
        this._moveTargetError = "";
        return;
      }
      try {
        const info = await stat(this.moveConfig.targetPath);
        this._moveTargetError = info.isDirectory ? "" : "Path is not a directory";
      } catch (e) {
        this._moveTargetError = errMsg(e);
      }
    }, DEBOUNCE_MS);
  }

  private _scan() {
    this._pathError = "";

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    if (!this.dir) {
      this.requestId++;
      this._scanPending = false;
      this._entries = [];
      if (!this.isExecuting) this._state = "idle";
      return;
    }

    this._scheduleScan(++this.requestId);
  }

  private _scheduleScan(requestId: number) {
    this._scanPending = true;
    this.debounceTimer = setTimeout(() => void this._runScan(requestId), DEBOUNCE_MS);
  }

  private async _preloadDurations() {
    if (!this.dir) return;
    if (!this.renameConfig.renamePattern.includes("$<length>")) return;
    await Promise.all(
      this._entries
        .filter((entry) => !entry.ignored && this._isVideoEntry(entry))
        .map((entry) => this._getVideoDuration(entry)),
    );
  }

  private async _runScan(currentId: number) {
    this.debounceTimer = null;
    if (currentId !== this.requestId) return;
    // A scan replaces the entries and resets the state: wait until the running operation has finished
    if (this.isExecuting) {
      this._scheduleScan(currentId);
      return;
    }
    this._scanPending = false;
    this._state = "scanning";
    this._durationCache = new SvelteMap();
    this._durationRequests = new SvelteMap();

    try {
      const info = await stat(this.dir);
      if (!info.isDirectory) {
        if (currentId !== this.requestId) return;
        this._pathError = "Path is not a directory";
        return;
      }

      const entries: Entry[] = [];
      this._scanCount = 0;

      await this._scanDir("", currentId, entries);

      if (currentId !== this.requestId) return;
      this._entries = this._sortEntries(entries);
      this._pathError = "";
    } catch (e) {
      if (currentId !== this.requestId) return;
      this._pathError = errMsg(e);
      this._entries = [];
    } finally {
      if (currentId === this.requestId) {
        this._state = "idle";
      }
    }
  }

  // Returns true if all non-system children of this directory would be deleted,
  // i.e. the directory would become empty after the operation.
  private async _scanDir(
    relPath: string,
    requestId: number,
    result: Entry[],
    rootResult: Entry[] = result,
    found = { excluded: false },
  ): Promise<boolean> {
    if (requestId !== this.requestId) return false;

    const fullPath = relPath ? `${this.dir}/${relPath}` : this.dir;
    let realEntries: DirEntry[];
    try {
      realEntries = await readDir(fullPath);
    } catch (e) {
      if (!relPath) throw e;
      return false;
    }
    realEntries = await Promise.all(realEntries.map((e) => this._resolveSymlink(e, fullPath)));

    let siblingMap: SvelteMap<string, SvelteSet<string>> | undefined;
    if (this.filters.orphanCheck) {
      siblingMap = new SvelteMap();
      for (const e of realEntries) {
        if (!e.name || !e.isFile) continue;
        const [base, ext] = lowerSplit(e.name);
        let exts = siblingMap.get(base);
        if (!exts) {
          exts = new SvelteSet<string>();
          siblingMap.set(base, exts);
        }
        exts.add(ext);
      }
    }

    let allWillBeDeleted = true;

    for (const entry of realEntries) {
      if (requestId !== this.requestId) return false;

      const entryRelPath = relPath ? `${relPath}/${entry.name}` : entry.name;
      const isSystem = SYSTEM_FILES.has(entry.name);
      let entryWillBeDeleted = false;
      if (this._compiledPatterns.exclude.some((r) => r.test(entryRelPath))) found.excluded = true;

      if (!entry.isFile) {
        const subResult: Entry[] = [];
        let childrenWouldBeEmpty = false;
        const below = { excluded: false };

        if (this.scanConfig.recursive && !entry.isSymlink) {
          const childrenExcluded = this._compiledPatterns.exclude.some((r) => r.test(entryRelPath));
          if (!childrenExcluded) {
            try {
              childrenWouldBeEmpty = await this._scanDir(entryRelPath, requestId, subResult, rootResult, below);
            } catch {
              childrenWouldBeEmpty = false;
            }
            if (requestId !== this.requestId) return false;
          }
        }

        if (matchesFilters(entryRelPath, false, this.filters, this._compiledPatterns)) {
          let passes = !this.filters.isEmpty;
          if (!passes) {
            const currentlyEmpty = await isEntryEmpty(`${this.dir}/${entryRelPath}`, false).catch(() => false);
            passes = currentlyEmpty || childrenWouldBeEmpty;
          }
          if (passes) {
            const dir: Entry = { path: entryRelPath, isFile: false, ignored: false };
            if (below.excluded) dir.containsExcluded = true;
            result.push(dir);
            entryWillBeDeleted = true;
          }
        }
        if (below.excluded) found.excluded = true;

        result.push(...subResult);
      } else {
        if (matchesFilters(entryRelPath, true, this.filters, this._compiledPatterns)) {
          if (!this.filters.isEmpty || (await isEntryEmpty(`${this.dir}/${entryRelPath}`, true).catch(() => false))) {
            let passesOrphanCheck = true;
            if (siblingMap) {
              const [base, ext] = lowerSplit(entry.name ?? "");
              // a camera sidecar IMG_O1234.AAE belongs to IMG_1234; only non-_O partners count for it
              passesOrphanCheck = isOrphanFile(base, ext, siblingMap, this.filters.orphanCheck!.partnerExtensions);
            }
            if (passesOrphanCheck) {
              result.push({ path: entryRelPath, isFile: true, ignored: false });
              entryWillBeDeleted = true;
            }
          }
        }
      }

      if (!isSystem && !entryWillBeDeleted) allWillBeDeleted = false;

      if (++this._scanCount % 200 === 0) {
        this._scanned = rootResult.length;
        this._entries = this._sortEntries(rootResult);
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (requestId !== this.requestId) return false;
      }
    }

    return allWillBeDeleted;
  }
}
