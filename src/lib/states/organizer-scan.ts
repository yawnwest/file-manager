import { readDir, stat, type DirEntry } from "@tauri-apps/plugin-fs";
import { isSystemFile } from "../constants";
import { isEntryEmpty, isOrphanFile, matchesFilters, type GlobMatcher } from "./organizer-filters";
import type { Entry, FilterConfig } from "./organizer-types";

/** How many entries the scan looks at between progress reports (which also let the page repaint) */
const PROGRESS_EVERY = 200;

export interface ScanOptions {
  /** The folder to list, without trailing slash */
  dir: string;
  recursive: boolean;
  filters: FilterConfig;
  patterns: { include: GlobMatcher[]; exclude: GlobMatcher[] };
  /** True once a newer scan replaced this one: the scan then stops and returns null */
  isStale: () => boolean;
  /** Called now and then with the entries found so far, unsorted */
  onProgress: (found: readonly Entry[]) => void;
}

/** Entries sorted by path as people read them: case-insensitive, numbers by value (`img2` before `img10`) */
export function sortEntries(entries: readonly Entry[]): Entry[] {
  return [...entries].sort((a, b) => a.path.localeCompare(b.path, undefined, { sensitivity: "base", numeric: true }));
}

/**
 * Lists the entries of `options.dir` that pass the filters, a folder before its contents. Throws if the folder
 * cannot be read; folders below it that cannot be read are skipped.
 * @returns the entries, unsorted, or null if the scan became stale
 */
export async function scanFolder(options: ScanOptions): Promise<Entry[] | null> {
  const found: Entry[] = [];
  await new FolderScan(options, found).scanDir("", found, { excluded: false });
  return options.isStale() ? null : found;
}

class FolderScan {
  private _visited = 0;

  constructor(
    private readonly _o: ScanOptions,
    /** Everything found so far, for progress reports */
    private readonly _found: readonly Entry[],
  ) {}

  private get _filters() {
    return this._o.filters;
  }

  private _isExcluded(relPath: string): boolean {
    return this._o.patterns.exclude.some((r) => r.test(relPath));
  }

  /**
   * Adds the matching entries of the folder at `relPath` to `result`, and sets `found.excluded` when an exclude
   * pattern hides one of them.
   * @returns whether every entry in the folder (system files aside) is listed, so that the folder will be empty
   *   once they are deleted
   */
  async scanDir(relPath: string, result: Entry[], found: { excluded: boolean }): Promise<boolean> {
    if (this._o.isStale()) return false;

    const fullPath = relPath ? `${this._o.dir}/${relPath}` : this._o.dir;
    let children: DirEntry[];
    try {
      children = await readDir(fullPath);
    } catch (e) {
      if (!relPath) throw e;
      return false;
    }
    children = await Promise.all(children.map((e) => resolveSymlink(e, fullPath)));
    const siblings = this._filters.orphanCheck ? siblingsByBase(children) : undefined;

    let allListed = true;
    for (const child of children) {
      if (this._o.isStale()) return false;

      const childRelPath = relPath ? `${relPath}/${child.name}` : child.name;
      if (this._isExcluded(childRelPath)) found.excluded = true;
      const listed = child.isFile
        ? await this._scanFile(child, childRelPath, result, siblings)
        : await this._scanFolder(child, childRelPath, result, found);
      if (this._o.isStale()) return false;
      if (!listed && !isSystemFile(child.name)) allListed = false;

      if (++this._visited % PROGRESS_EVERY === 0) {
        this._o.onProgress(this._found);
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (this._o.isStale()) return false;
      }
    }
    return allListed;
  }

  /** Adds the folder (when it matches) and then its contents. @returns whether the folder itself is listed */
  private async _scanFolder(
    folder: DirEntry,
    relPath: string,
    result: Entry[],
    found: { excluded: boolean },
  ): Promise<boolean> {
    const contents: Entry[] = [];
    const below = { excluded: false };
    let contentsAllListed = false;
    if (this._o.recursive && !folder.isSymlink && !this._isExcluded(relPath)) {
      try {
        contentsAllListed = await this.scanDir(relPath, contents, below);
      } catch {
        contentsAllListed = false;
      }
      if (this._o.isStale()) return false;
    }

    let listed = false;
    if (matchesFilters(relPath, false, this._filters, this._o.patterns)) {
      // a folder also counts as empty when everything in it is listed for deletion
      listed =
        !this._filters.isEmpty ||
        (await isEntryEmpty(`${this._o.dir}/${relPath}`, false).catch(() => false)) ||
        contentsAllListed;
      if (listed) {
        const entry: Entry = { path: relPath, isFile: false, ignored: false };
        if (below.excluded) entry.containsExcluded = true;
        result.push(entry);
      }
    }
    if (below.excluded) found.excluded = true;
    result.push(...contents);
    return listed;
  }

  /** @returns whether the file is listed */
  private async _scanFile(
    file: DirEntry,
    relPath: string,
    result: Entry[],
    siblings: ReadonlyMap<string, ReadonlySet<string>> | undefined,
  ): Promise<boolean> {
    if (!matchesFilters(relPath, true, this._filters, this._o.patterns)) return false;
    if (this._filters.isEmpty && !(await isEntryEmpty(`${this._o.dir}/${relPath}`, true).catch(() => false))) {
      return false;
    }
    if (siblings) {
      const [base, ext] = lowerSplit(file.name);
      // a camera sidecar IMG_O1234.AAE belongs to IMG_1234; only non-_O partners count for it
      if (!isOrphanFile(base, ext, siblings, this._filters.orphanCheck!.partnerExtensions)) return false;
    }
    result.push({ path: relPath, isFile: true, ignored: false });
    return true;
  }
}

function lowerSplit(name: string): [base: string, ext: string] {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? [name.slice(0, dot).toLowerCase(), name.slice(dot + 1).toLowerCase()] : [name.toLowerCase(), ""];
}

/** The extensions of the files in a folder by lowercase base name, for the orphan check */
function siblingsByBase(children: readonly DirEntry[]): Map<string, Set<string>> {
  const siblings = new Map<string, Set<string>>();
  for (const child of children) {
    if (!child.name || !child.isFile) continue;
    const [base, ext] = lowerSplit(child.name);
    let exts = siblings.get(base);
    if (!exts) siblings.set(base, (exts = new Set()));
    exts.add(ext);
  }
  return siblings;
}

/**
 * readDir does not follow symlinks, so a link is neither file nor directory. A link to a folder counts as a
 * folder (and is never scanned into); any other link, also a dangling one, counts as a file: deleting, moving
 * and renaming act on the link itself.
 */
async function resolveSymlink(entry: DirEntry, dirPath: string): Promise<DirEntry> {
  if (!entry.isSymlink) return entry;
  const target = await stat(`${dirPath}/${entry.name}`).catch(() => null);
  const isDirectory = target?.isDirectory ?? false;
  return { ...entry, isFile: !isDirectory, isDirectory };
}
