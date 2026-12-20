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

export interface GlobMatcher {
  test(path: string): boolean;
}

type GlobToken =
  | { kind: "char"; ch: string }
  /** `?`: one character within a segment */
  | { kind: "any" }
  /** `*`: any characters within a segment */
  | { kind: "star" }
  /** `**` (not next to a `/`): any characters, `/` included */
  | { kind: "globstar" }
  /** `**` followed by a slash: zero or more whole folders, e.g. `a/` or `a/b/` */
  | { kind: "dirs" }
  /** `/**`: nothing, or `/` followed by anything */
  | { kind: "rest" };

/**
 * Compiles a gitignore-style glob for relative paths:
 * - No '/' in pattern → match against basename (anywhere in path)
 * - Leading '/' → anchor to root
 * - '/' elsewhere → match against full relative path
 *
 * Matching does not use a regular expression: a glob such as `*a*a*a*a*a*b` would make a regex backtrack
 * for seconds on one long name (and safe-regex2 rejects even `*.jpg` as a regex, so it cannot tell them apart).
 * The matcher below takes at most O(tokens × length²) steps.
 */
export function compileGlob(pattern: string): GlobMatcher {
  let p = pattern.endsWith("/") ? pattern.slice(0, -1) : pattern;
  const hasLeadingSlash = p.startsWith("/");
  if (hasLeadingSlash) p = p.slice(1);
  const matchFilenameOnly = !hasLeadingSlash && !p.includes("/");

  const tokens: GlobToken[] = matchFilenameOnly ? [{ kind: "dirs" }] : [];
  for (let i = 0; i < p.length;) {
    if (p.startsWith("**/", i)) {
      tokens.push({ kind: "dirs" });
      i += 3;
    } else if (p.startsWith("/**", i) && p[i + 3] !== "/") {
      tokens.push({ kind: "rest" });
      i += 3;
    } else if (p.startsWith("**", i)) {
      tokens.push({ kind: "globstar" });
      i += 2;
    } else {
      const ch = p[i++];
      tokens.push(ch === "*" ? { kind: "star" } : ch === "?" ? { kind: "any" } : { kind: "char", ch });
    }
  }
  return { test: (path) => matchGlobTokens(tokens, path) };
}

function matchGlobTokens(tokens: GlobToken[], s: string): boolean {
  const n = s.length;
  // memo[t * (n + 1) + i]: 0 unknown, 1 tokens[t..] match s[i..], 2 they do not
  const memo = new Uint8Array((tokens.length + 1) * (n + 1));

  const from = (t: number, i: number): boolean => {
    const key = t * (n + 1) + i;
    if (memo[key]) return memo[key] === 1;
    let result = false;
    if (t === tokens.length) {
      result = i === n;
    } else {
      const token = tokens[t];
      switch (token.kind) {
        case "char":
          result = s[i] === token.ch && from(t + 1, i + 1);
          break;
        case "any":
          result = i < n && s[i] !== "/" && from(t + 1, i + 1);
          break;
        case "star":
          result = from(t + 1, i) || (i < n && s[i] !== "/" && from(t, i + 1));
          break;
        case "globstar":
          result = from(t + 1, i) || (i < n && from(t, i + 1));
          break;
        case "dirs":
          result = from(t + 1, i);
          for (let j = i; !result && j < n; j++) if (s[j] === "/") result = from(t + 1, j + 1);
          break;
        case "rest":
          result = from(t + 1, i);
          if (s[i] === "/") for (let j = i + 1; !result && j <= n; j++) result = from(t + 1, j);
          break;
      }
    }
    memo[key] = result ? 1 : 2;
    return result;
  };
  return from(0, 0);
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
  compiled: { include: GlobMatcher[]; exclude: GlobMatcher[] },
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
