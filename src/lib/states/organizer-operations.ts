import { invoke } from "@tauri-apps/api/core";
import { readDir, rename } from "@tauri-apps/plugin-fs";
import { errMsg } from "../utils/errors";
import { pathExists } from "../utils/fs";
import { isEmptyAfterDeletion, isEntryEmpty } from "./organizer-filters";
import { groupByDepthDeepestFirst, sourcesNeedingTempName, tempRenamePath } from "./organizer-rename";
import type { Entry } from "./organizer-types";

/** What an operation does to each entry, by full target path */
type Plan = [entry: Entry, target: string][];

function fail(entry: Entry, message: string) {
  entry.status = { ok: false, message };
}

/**
 * Drops the entries that share a target with another one and marks them "Name conflict with another entry":
 * whichever went first would take the name, and the others would fail or, worse, be lost.
 */
export function withoutNameConflicts(plan: Plan): Plan {
  const claims = new Map<string, number>();
  for (const [, target] of plan) claims.set(target, (claims.get(target) ?? 0) + 1);
  return plan.filter(([entry, target]) => {
    if (claims.get(target) === 1) return true;
    fail(entry, "Name conflict with another entry");
    return false;
  });
}

/**
 * Moves the entries that are not ignored to the Trash, each marked with the outcome. A folder is kept when it
 * holds an ignored entry or one an exclude pattern hides (trashing it would take them along); with `onlyEmpty`
 * also when it is not empty, or will not be once the other entries are trashed.
 */
export async function trashEntries(dir: string, entries: readonly Entry[], onlyEmpty: boolean): Promise<void> {
  const eligible: Entry[] = [];
  const eligiblePaths = new Set<string>();
  const ignoredPaths = entries.filter((e) => e.ignored).map((e) => e.path);
  // Reverse order visits the contents of a folder before the folder itself
  for (const entry of [...entries].reverse()) {
    if (entry.ignored) continue;
    const fullPath = `${dir}/${entry.path}`;
    try {
      if (!(await pathExists(fullPath))) {
        fail(entry, "Not found");
        continue;
      }
      // Trashing the folder would take the ignored entry with it; its other entries are trashed one by one
      if (!entry.isFile && ignoredPaths.some((p) => p.startsWith(`${entry.path}/`))) {
        fail(entry, "Contains ignored entries");
        continue;
      }
      // Same for entries the exclude patterns hide from the list
      if (entry.containsExcluded) {
        fail(entry, "Contains excluded entries");
        continue;
      }
      if (onlyEmpty && !(await isEmptyOrWillBe(entry, fullPath, eligiblePaths))) {
        fail(entry, "Not empty");
        continue;
      }
      eligible.push(entry);
      eligiblePaths.add(entry.path);
    } catch (e) {
      fail(entry, errMsg(e));
    }
  }

  // a folder in the batch takes its contents along
  const paths = eligible
    .filter((entry) => !eligible.some((other) => other !== entry && entry.path.startsWith(`${other.path}/`)))
    .map((entry) => `${dir}/${entry.path}`);
  if (paths.length === 0) return;

  try {
    await invoke("move_to_trash", { paths });
    for (const entry of eligible) entry.status = { ok: true };
  } catch (e) {
    // The Trash reports one error for the whole batch, possibly after moving some of it:
    // whatever is gone from its place was trashed
    const message = errMsg(e);
    for (const entry of eligible) {
      const stillThere = await pathExists(`${dir}/${entry.path}`).catch(() => true);
      entry.status = stillThere ? { ok: false, message } : { ok: true };
    }
  }
}

/**
 * Like the scan's "Is empty" check: a folder also counts as empty when everything left in it is about to be
 * deleted, so a folder holding only empty files goes to the Trash together with them.
 */
async function isEmptyOrWillBe(entry: Entry, fullPath: string, eligiblePaths: ReadonlySet<string>) {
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
 * Renames the entries that are not ignored and have no status yet to the name `newNameOf` gives (null: leave
 * it), within their folder; each renamed or failed entry is marked with the outcome. Never overwrites a file.
 */
export async function renameEntries(
  dir: string,
  entries: readonly Entry[],
  newNameOf: (entry: Entry) => string | null,
): Promise<void> {
  const plan: Plan = [];
  for (const entry of entries) {
    if (entry.ignored) continue;
    const newName = newNameOf(entry);
    if (newName === null) continue;
    const folder = entry.path.includes("/") ? entry.path.slice(0, entry.path.lastIndexOf("/") + 1) : "";
    const target = `${dir}/${folder}${newName}`;
    if (target !== `${dir}/${entry.path}`) plan.push([entry, target]);
  }

  const pending = withoutNameConflicts(plan).filter(([entry]) => !entry.status);
  // Deepest entries first: renaming a folder before its contents would leave their old paths dangling.
  // A target always lies in its source's folder, so swaps and chains stay within one level.
  for (const level of groupByDepthDeepestFirst(pending, ([entry]) => entry.path)) {
    await renameLevel(dir, level);
  }
}

/** Renames entries of one folder depth in two phases, parking sources that another entry targets. */
async function renameLevel(dir: string, pending: Plan) {
  const needsTemp = sourcesNeedingTempName(pending.map(([entry, target]) => [`${dir}/${entry.path}`, target]));

  // Phase 1: check sources and park the ones another entry wants to take over (swaps, chains).
  const currentPaths = new Map<Entry, string>();
  for (const [entry] of pending) {
    const oldFullPath = `${dir}/${entry.path}`;
    try {
      if (!(await pathExists(oldFullPath))) {
        fail(entry, "Not found");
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
      fail(entry, errMsg(e));
    }
  }

  // Phase 2: every target that belonged to a parked source is free now, so any existing target is a real clash.
  for (const [entry, target] of pending) {
    const currentPath = currentPaths.get(entry);
    if (currentPath === undefined) continue;
    const oldFullPath = `${dir}/${entry.path}`;
    try {
      if (await pathExists(target)) {
        fail(entry, "Already exists");
      } else {
        await rename(currentPath, target);
        entry.status = { ok: true };
        continue;
      }
    } catch (e) {
      fail(entry, errMsg(e));
    }
    if (currentPath !== oldFullPath) {
      await restoreParked(entry, currentPath, oldFullPath);
    }
  }
}

/** Moves a file parked under a temporary name back to its original path after its rename failed. */
async function restoreParked(entry: Entry, tempPath: string, oldFullPath: string) {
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
  fail(entry, `${reason}; left as ${tempName}`);
}

/**
 * Moves the files that are not ignored and have no status yet into the folder `targetDir`, each marked with the
 * outcome. Never overwrites a file; also moves to another drive.
 */
export async function moveEntries(dir: string, entries: readonly Entry[], targetDir: string): Promise<void> {
  const plan: Plan = [];
  for (const entry of entries) {
    if (entry.ignored || !entry.isFile) continue;
    const basename = entry.path.split("/").pop();
    if (basename) plan.push([entry, `${targetDir}/${basename}`]);
  }

  for (const [entry, target] of withoutNameConflicts(plan)) {
    if (entry.status) continue;
    const oldFullPath = `${dir}/${entry.path}`;
    try {
      if (!(await pathExists(oldFullPath))) {
        fail(entry, "Not found");
        continue;
      }
      if (await pathExists(target)) {
        fail(entry, "Already exists");
        continue;
      }
      // the backend falls back to copy + delete when the target is on another volume
      await invoke("move_file", { from: oldFullPath, to: target });
      entry.status = { ok: true };
    } catch (e) {
      fail(entry, errMsg(e));
    }
  }
}
