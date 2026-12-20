import { appConfigDir, join } from "@tauri-apps/api/path";
import { exists, mkdir, readDir, readTextFile, remove, rename, writeTextFile } from "@tauri-apps/plugin-fs";
import { errMsg } from "../utils/errors";
import { fileNameKey, parseProfile, profileFileName, serializeProfile, type Profile } from "./organizer-profiles";

/** A file in the profile folder; `profile` is null when the file could not be read, `error` says why. */
export interface ProfileEntry {
  fileName: string;
  profile: Profile | null;
  error: string;
}

export function entryLabel(entry: ProfileEntry): string {
  return entry.profile?.name ?? entry.fileName.replace(/\.json$/i, "");
}

/** The organizer profiles stored as one JSON file each in `<app config folder>/profiles`. */
export class ProfileStore {
  private _entries: ProfileEntry[] = $state([]);
  private _dir: string | null = null;

  get entries(): readonly ProfileEntry[] {
    return this._entries;
  }

  async dir(): Promise<string> {
    this._dir ??= await join(await appConfigDir(), "profiles");
    return this._dir;
  }

  /** Reads all profiles again. A file that cannot be read is listed with its error instead of left out. */
  async refresh() {
    const dir = await this.dir();
    if (!(await exists(dir))) {
      this._entries = [];
      return;
    }
    const files = (await readDir(dir)).filter((e) => e.isFile && e.name.toLowerCase().endsWith(".json"));
    const entries = await Promise.all(
      files.map(async ({ name }): Promise<ProfileEntry> => {
        try {
          return { fileName: name, profile: parseProfile(await readTextFile(await join(dir, name))), error: "" };
        } catch (e) {
          return { fileName: name, profile: null, error: errMsg(e) };
        }
      }),
    );
    entries.sort((a, b) => entryLabel(a).localeCompare(entryLabel(b), undefined, { sensitivity: "base" }));
    this._entries = entries;
  }

  find(fileName: string): ProfileEntry | undefined {
    return this._entries.find((e) => e.fileName === fileName);
  }

  /** The listed entry a profile named `name` would overwrite, if any. */
  conflict(name: string): ProfileEntry | undefined {
    const key = fileNameKey(profileFileName(name));
    return this._entries.find((e) => fileNameKey(e.fileName) === key);
  }

  /**
   * Writes `profile` to `fileName` (by default the one derived from its name), replacing that file, and
   * returns the file name. The content goes to a temporary file first, so a failed write leaves the old one.
   */
  async save(profile: Profile, fileName = profileFileName(profile.name)): Promise<string> {
    const dir = await this.dir();
    await mkdir(dir, { recursive: true });
    const target = await join(dir, fileName);
    const temp = `${target}.tmp`;
    await writeTextFile(temp, serializeProfile(profile));
    await rename(temp, target);
    await this.refresh();
    return fileName;
  }

  async delete(fileName: string) {
    await remove(await join(await this.dir(), fileName));
    await this.refresh();
  }
}
