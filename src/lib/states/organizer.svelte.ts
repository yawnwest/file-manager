import { isVideoPath } from "../constants";
import { errMsg } from "../utils/errors";
import { expandHome } from "../utils/home";
import { stat } from "@tauri-apps/plugin-fs";
import safeRegex from "safe-regex2";
import { compileGlob } from "./organizer-filters";
import { VideoDurations } from "./organizer-durations.svelte";
import { home } from "./home.svelte";
import { moveEntries, renameEntries, trashEntries } from "./organizer-operations";
import { scanFolder, sortEntries } from "./organizer-scan";
import { computeNewName, LENGTH_PLACEHOLDER, patternError } from "./organizer-rename";
import { defaultFilters, defaultRenameConfig, type Profile, type ProfileSection } from "./organizer-profiles";
import type { Action, Entry, FilterConfig, MoveConfig, RenameConfig, ScanConfig, State } from "./organizer-types";

export type { EntryStatus } from "./organizer-types";
export type { Action, Entry, FilterConfig, MoveConfig, RenameConfig, ScanConfig, State };

const DEBOUNCE_MS = 300;

export class Organizer {
  // --- Path ---
  /** The folder field's text as typed (a bound input must get back exactly what it set) */
  path = $state("");
  /** `path` with `~` resolved and without trailing slashes: the folder the operations work in */
  readonly dir = $derived(expandHome(this.path, home.dir).replace(/\/+$/, ""));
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
  /** The move target field's text with `~` resolved: the folder entries are moved into */
  readonly moveTarget = $derived(expandHome(this.moveConfig.targetPath, home.dir));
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
      return { regex: null, error: patternError(this.renameConfig.matchPattern, e) };
    }
  });
  readonly renamePatternError = $derived(this._renameRegexResult.error);
  private readonly _renameRegex = $derived(this._renameRegexResult.regex);

  // --- Entries ---
  private _entries: Entry[] = $state([]);
  private readonly _durations = new VideoDurations();
  /** Whether the rename pattern uses the videos' lengths */
  readonly needsDuration = $derived(this.renameConfig.renamePattern.includes(LENGTH_PLACEHOLDER));
  readonly entryCount = $derived(this._entries.length);
  readonly activeCount = $derived(this._entries.filter((e) => !e.ignored).length);
  readonly durationLoading = $derived(this._durations.loading);
  readonly durationVersion = $derived(this._durations.version);
  readonly renameCount = $derived(
    this._entries.filter((e) => {
      if (e.ignored) return false;
      const duration = this._durations.cache.get(e.path) ?? "";
      return computeNewName(e, this._renameRegex, this.renameConfig.renamePattern, duration) !== null;
    }).length,
  );

  // --- Scan progress ---
  private _scanned = $state(0);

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

  get durationCache(): ReadonlyMap<string, string> {
    return this._durations.cache;
  }

  private _isVideoEntry(entry: Entry): boolean {
    return entry.isFile && isVideoPath(entry.path);
  }

  previewName(entry: Entry, durationHint?: string): string | null {
    if (!this._renameRegex) return null;
    if (this.needsDuration && !this._isVideoEntry(entry)) return null;
    const duration = durationHint || (this.needsDuration ? (this._durations.cache.get(entry.path) ?? "") : "");
    return computeNewName(entry, this._renameRegex, this.renameConfig.renamePattern, duration);
  }

  /** The length of a listed video, read once per scan; "" for other entries or when it is unknown. */
  async ensureDuration(entry: Entry): Promise<string> {
    if (!this._isVideoEntry(entry)) return "";
    return this._durations.get(entry.path, `${this.dir}/${entry.path}`);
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
        void this.moveTarget;
        this._validateMoveTarget();
      });
      $effect(() => {
        if (this.action === "move") this.filters.excludeFolders = true;
      });
      $effect(() => {
        void this._entries;
        if (this.needsDuration) void this._preloadDurations();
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
      await trashEntries(this.dir, this._entries, this.filters.isEmpty);
    } finally {
      this._state = "done";
    }
  }

  async renameAll() {
    if (!this._settled || this.durationLoading) return;
    this._state = "renaming";
    try {
      if (this.needsDuration) await this._preloadDurations();
      const regex = this._renameRegex;
      const pattern = this.renameConfig.renamePattern;
      await renameEntries(this.dir, this._entries, (entry) =>
        computeNewName(entry, regex, pattern, this._durations.cache.get(entry.path) ?? ""),
      );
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
        const targetInfo = await stat(this.moveTarget);
        if (!targetInfo.isDirectory) {
          this._moveTargetError = "Path is not a directory";
          return;
        }
      } catch (e) {
        this._moveTargetError = errMsg(e);
        return;
      }

      await moveEntries(this.dir, this._entries, this.moveTarget);
    } finally {
      this._state = "done";
    }
  }

  // --- Private methods ---

  private _validateMoveTarget() {
    if (this.moveDebounceTimer) clearTimeout(this.moveDebounceTimer);
    this.moveDebounceTimer = setTimeout(async () => {
      if (!this.moveTarget) {
        this._moveTargetError = "";
        return;
      }
      try {
        const info = await stat(this.moveTarget);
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
    await Promise.all(
      this._entries
        .filter((entry) => !entry.ignored && this._isVideoEntry(entry))
        .map((entry) => this.ensureDuration(entry)),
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
    this._durations.reset();

    try {
      const info = await stat(this.dir);
      if (!info.isDirectory) {
        if (currentId !== this.requestId) return;
        this._pathError = "Path is not a directory";
        return;
      }

      const entries = await scanFolder({
        dir: this.dir,
        recursive: this.scanConfig.recursive,
        filters: this.filters,
        patterns: this._compiledPatterns,
        isStale: () => currentId !== this.requestId,
        onProgress: (found) => {
          this._scanned = found.length;
          this._entries = sortEntries(found);
        },
      });

      if (entries === null || currentId !== this.requestId) return;
      this._entries = sortEntries(entries);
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
}
