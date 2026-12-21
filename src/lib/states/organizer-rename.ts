import { isVideoPath } from "../constants";
import { errMsg } from "../utils/errors";
import type { Entry } from "./organizer-types";

/** The rename pattern's placeholder for a video's length */
export const LENGTH_PLACEHOLDER = "$<length>";

/** A length in seconds as `hh-mm-ss`, the form `$<length>` puts into a name. */
export function formatDuration(seconds: number): string {
  const rounded = Math.max(0, Math.round(seconds));
  const hours = Math.floor(rounded / 3600);
  const minutes = Math.floor((rounded % 3600) / 60);
  const secs = rounded % 60;
  return [hours, minutes, secs].map((value) => String(value).padStart(2, "0")).join("-");
}

/**
 * Applies a rename pattern to a filename using named capture groups.
 *
 * Placeholders in `renamePattern` of the form `$<groupName>` are replaced
 * with the corresponding named capture group value from the regex match.
 * For files, the original extension is preserved. Returns `null` if the
 * regex does not match.
 *
 * @example
 * // Regex: /(?<year>\d{4})-(?<month>\d{2})/
 * // renamePattern: "$<month>_$<year>"
 * applyRename("2024-03.txt", true, regex, "$<month>_$<year>") // "03_2024.txt"
 */
export function applyRename(
  name: string,
  isFile: boolean,
  regex: RegExp,
  renamePattern: string,
  duration: string = "",
): string | null {
  const match = regex.exec(name);
  if (!match) return null;

  const dot = isFile ? name.lastIndexOf(".") : -1;
  const ext = dot > 0 ? name.slice(dot) : "";
  const base = dot > 0 ? name.slice(0, dot) : name;

  const groups = match.groups ?? {};
  let newStem = renamePattern.replaceAll("$<filename>", base);
  const requiresLength = renamePattern.includes(LENGTH_PLACEHOLDER);
  if (requiresLength) {
    if (!isFile || !isVideoPath(name)) return null;
    if (!duration) return null;
  }
  newStem = newStem.replaceAll(LENGTH_PLACEHOLDER, `[[${duration}]]`);
  for (const [key, value] of Object.entries(groups)) {
    if (key === "length") continue;
    newStem = newStem.replaceAll(`$<${key}>`, value ?? "");
  }
  newStem = newStem.replace(/[/\\]/g, "_").replace(/\0/g, "");

  const newName = isFile && !(ext && newStem.endsWith(ext)) ? newStem + ext : newStem;
  // An empty pattern result would leave only the extension (a hidden file) or no name at all; . and .. are no
  // names either. Such entries are treated like ones the pattern does not match.
  if (newName === ext || newName === "." || newName === "..") return null;
  return newName;
}

/**
 * Computes the new name for an entry based on a regex and rename pattern.
 *
 * Extracts the filename from `entry.path` and delegates to `applyRename`.
 * Returns `null` if `regex` is `null` or the path has no filename component.
 */
export function computeNewName(
  entry: Entry,
  regex: RegExp | null,
  renamePattern: string,
  duration: string = "",
): string | null {
  if (!regex) return null;
  const filename = entry.path.split("/").pop();
  if (!filename) return null;
  return applyRename(filename, entry.isFile, regex, renamePattern, duration);
}

/**
 * Returns the sources that must be moved to a temporary name before any rename runs:
 * - another rename targets their current path (swaps and chains such as `a → b, b → c`); renaming them
 *   directly in order would overwrite a file that has not been moved yet;
 * - only the letter case changes (`photo.JPG → Photo.JPG`); on case-insensitive file systems (macOS,
 *   Windows) the target "exists" as the file itself until it is moved away.
 */
export function sourcesNeedingTempName(renames: Iterable<readonly [source: string, target: string]>): Set<string> {
  const list = [...renames];
  const targets = new Set(list.map(([, target]) => target));
  const isCaseOnly = (source: string, target: string) => source.toLowerCase() === target.toLowerCase();
  return new Set(
    list
      .filter(([source, target]) => source !== target && (targets.has(source) || isCaseOnly(source, target)))
      .map(([source]) => source),
  );
}

/** A unique sibling path to park `path` under while a swap or chain rename is in progress. */
export function tempRenamePath(path: string): string {
  return `${path}.fm-renaming-${crypto.randomUUID().slice(0, 8)}`;
}

/**
 * Groups items by the depth of their relative path (number of `/`), deepest level first, keeping the
 * original order within a level.
 */
export function groupByDepthDeepestFirst<T>(items: readonly T[], pathOf: (item: T) => string): T[][] {
  const byDepth = new Map<number, T[]>();
  for (const item of items) {
    const depth = pathOf(item).split("/").length - 1;
    const level = byDepth.get(depth);
    if (level) level.push(item);
    else byDepth.set(depth, [item]);
  }
  return [...byDepth].sort(([a], [b]) => b - a).map(([, level]) => level);
}

/**
 * The names of the named groups in a match pattern, for the `$<name>` snippets; each name once, also when the
 * pattern (invalidly) uses it twice, e.g. after clicking a snippet button twice.
 */
export function groupNames(matchPattern: string): string[] {
  return [...new Set([...matchPattern.matchAll(/\(\?<(\w+)>/g)].map((m) => m[1]))];
}

/**
 * The message for a match pattern that does not compile. A group name used twice (e.g. after clicking a snippet
 * button twice) is named, but only when it is the cause: the pattern must compile once the repeated name is
 * changed, since a name may appear in two alternatives (`(?<y>a)|(?<y>b)`). Otherwise the engine's message.
 */
export function patternError(matchPattern: string, error: unknown): string {
  const names = [...matchPattern.matchAll(/\(\?<(\w+)>/g)].map((m) => m[1]);
  for (const name of new Set(names.filter((n, i) => names.indexOf(n) !== i))) {
    let seen = 0;
    const renamed = matchPattern.replace(new RegExp(`\\(\\?<${name}>`, "g"), (group) =>
      seen++ === 0 ? group : `(?<${name}_${seen}_>`,
    );
    if (compiles(renamed)) return `The group name "${name}" is used more than once`;
  }
  return errMsg(error);
}

function compiles(pattern: string): boolean {
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}
