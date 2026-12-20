import { SYSTEM_FILES } from "../constants";
import { readDir, stat } from "@tauri-apps/plugin-fs";
import type { FilterConfig } from "./organizer-types";

export async function isEntryEmpty(fullPath: string, isFile: boolean): Promise<boolean> {
  try {
    if (isFile) {
      const info = await stat(fullPath);
      return (info.size ?? 0) === 0;
    } else {
      const children = await readDir(fullPath);
      return children.every((c) => SYSTEM_FILES.has(c.name));
    }
  } catch {
    return false;
  }
}

/**
 * Whether the folder at `folderRelPath` is empty once `deletedPaths` (relative paths) are deleted: every child
 * on disk is either a system file or deleted along with it.
 */
export function isEmptyAfterDeletion(
  folderRelPath: string,
  childNames: string[],
  deletedPaths: ReadonlySet<string>,
): boolean {
  return childNames.every((name) => SYSTEM_FILES.has(name) || deletedPaths.has(`${folderRelPath}/${name}`));
}

export function globToRegex(pattern: string): RegExp | null {
  // gitignore semantics:
  // - No '/' in pattern → match against basename (anywhere in path)
  // - Leading '/' → anchor to root
  // - '/' elsewhere → match against full relative path
  let p = pattern.endsWith("/") ? pattern.slice(0, -1) : pattern;

  const hasLeadingSlash = p.startsWith("/");
  if (hasLeadingSlash) p = p.slice(1);

  const matchFilenameOnly = !hasLeadingSlash && !p.includes("/");

  const escaped = p.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  let regexStr = escaped
    .replace(/\*\*/g, "\x00")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\x00\//g, "([^/]+/)*")
    .replace(/\/\x00/g, "(/.*)?")
    .replace(/\x00/g, ".*");

  if (matchFilenameOnly) regexStr = `(.*\/)?${regexStr}`;

  try {
    return new RegExp(`^${regexStr}$`);
  } catch {
    return null;
  }
}

// Without partner extensions nothing counts as an orphan: otherwise every file would be listed (and could be
// trashed) as soon as "Only orphans" is ticked, before any extension is typed in.
export function isOrphan(siblingExtensions: ReadonlySet<string>, partnerExtensions: string[]): boolean {
  return partnerExtensions.length > 0 && !partnerExtensions.some((ext) => siblingExtensions.has(ext));
}

// Camera sidecar files (e.g. IMG_O1234.AAE) use an _O prefix before the image number; the partner JPEG omits it.
// Replaces the first _o that is followed by a digit, so IMG_O1234 → IMG_1234 while names like photo_of_cat stay as
// they are. Expects a lowercased base.
export function normalizeOrphanBase(base: string): string {
  return base.replace(/_o(?=\d)/, "_");
}

/**
 * Whether a file with the lowercased `base` and `ext` has no partner among its siblings.
 * `siblingsByBase` maps each lowercased base name in the directory to its lowercased extensions.
 * Only camera sidecars (.aae) use the _O naming; any other file is looked up under its own base.
 */
export function isOrphanFile(
  base: string,
  ext: string,
  siblingsByBase: ReadonlyMap<string, ReadonlySet<string>>,
  partnerExtensions: string[],
): boolean {
  if (partnerExtensions.length === 0) return false;
  const siblings = siblingsByBase.get(ext === "aae" ? normalizeOrphanBase(base) : base);
  return !siblings || isOrphan(siblings, partnerExtensions);
}

export function matchesFilters(
  relPath: string,
  isFile: boolean,
  f: FilterConfig,
  compiled: { include: RegExp[]; exclude: RegExp[] },
): boolean {
  if (f.excludeFiles && isFile) return false;
  if (f.excludeFolders && !isFile) return false;

  const name = relPath.split("/").pop()!;

  if (f.excludeSystemFiles && SYSTEM_FILES.has(name)) return false;

  if (compiled.include.length > 0) {
    if (!compiled.include.some((r) => r.test(relPath))) return false;
  }

  if (compiled.exclude.length > 0) {
    if (compiled.exclude.some((r) => r.test(relPath))) return false;
  }

  return true;
}
