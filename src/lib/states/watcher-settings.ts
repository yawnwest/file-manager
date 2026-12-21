import { appConfigDir, join } from "@tauri-apps/api/path";
import { mkdir, readTextFile, rename, writeTextFile } from "@tauri-apps/plugin-fs";

/** The settings file in the app's config folder; `.tmp` is appended while it is written */
export const SETTINGS_FILE = "watcher.json";

export interface WatcherSettings {
  /** The folder watched last; empty when none */
  folder: string;
}

/** Where the watched folder is kept between runs of the app */
export interface FolderStore {
  loadFolder(): Promise<string>;
  saveFolder(folder: string): Promise<void>;
}

/** Reads the settings file; broken or foreign content gives no folder rather than an error. */
export function parseWatcherSettings(text: string): WatcherSettings {
  try {
    const data: unknown = JSON.parse(text);
    if (data && typeof data === "object" && "folder" in data && typeof data.folder === "string") {
      return { folder: data.folder };
    }
  } catch {
    // fall through
  }
  return { folder: "" };
}

/**
 * The watcher's settings in `<app config folder>/watcher.json`. Its path (and that of the temporary file) must
 * match the `fs:allow-write-text-file` entry in `src-tauri/capabilities/default.json`.
 */
export class WatcherSettingsStore implements FolderStore {
  private async file(): Promise<{ dir: string; path: string }> {
    const dir = await appConfigDir();
    return { dir, path: await join(dir, SETTINGS_FILE) };
  }

  async loadFolder(): Promise<string> {
    try {
      return parseWatcherSettings(await readTextFile((await this.file()).path)).folder;
    } catch {
      // not saved yet
      return "";
    }
  }

  /** Writes to a temporary file first, so a failed write leaves the old settings. */
  async saveFolder(folder: string): Promise<void> {
    const { dir, path } = await this.file();
    await mkdir(dir, { recursive: true });
    const temp = `${path}.tmp`;
    const settings: WatcherSettings = { folder };
    await writeTextFile(temp, `${JSON.stringify(settings, null, 2)}\n`);
    await rename(temp, path);
  }
}
