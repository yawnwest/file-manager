import { exists, lstat } from "@tauri-apps/plugin-fs";

/**
 * Whether anything is at `path`, a dangling symlink included. `exists` follows symlinks and reports a link
 * whose target is gone as missing, although the link itself can be deleted, moved, renamed or overwritten.
 */
export async function pathExists(path: string): Promise<boolean> {
  if (await exists(path)) return true;
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}
