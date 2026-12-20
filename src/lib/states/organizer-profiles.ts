import type { Action, FilterConfig, MoveConfig, RenameConfig } from "./organizer-types";

/** Format version written into every profile file; files with a higher version are refused. */
export const PROFILE_VERSION = 1;

export const PROFILE_SECTIONS = ["filters", "action", "move", "rename"] as const;
export type ProfileSection = (typeof PROFILE_SECTIONS)[number];

export const SECTION_LABELS: Record<ProfileSection, string> = {
  filters: "Filters",
  action: "Action",
  move: "Move target",
  rename: "Rename",
};

export const MAX_PROFILE_NAME_LENGTH = 100;

export type ProfileFilters = FilterConfig & { recursive: boolean };

/** A named set of organizer settings. A section left out is not touched when the profile is loaded. */
export interface Profile {
  name: string;
  filters?: ProfileFilters;
  action?: Action;
  move?: MoveConfig;
  rename?: RenameConfig;
}

const ACTIONS: readonly Action[] = ["delete", "move", "rename"];

export function defaultFilters(): FilterConfig {
  return {
    includePatterns: [],
    excludePatterns: [],
    excludeFiles: false,
    excludeFolders: false,
    excludeSystemFiles: true,
    isEmpty: false,
  };
}

export function defaultRenameConfig(): RenameConfig {
  return { matchPattern: ".*", renamePattern: "$<filename>" };
}

/** The sections worth saving while `action` is chosen: a move target only for Move, patterns only for Rename. */
export function relevantSections(action: Action): ProfileSection[] {
  return PROFILE_SECTIONS.filter(
    (section) => (section !== "move" || action === "move") && (section !== "rename" || action === "rename"),
  );
}

export function profileSections(profile: Profile): ProfileSection[] {
  return PROFILE_SECTIONS.filter((section) => profile[section] !== undefined);
}

/** A copy of `profile` holding only `sections`. */
export function pickSections(profile: Profile, sections: readonly ProfileSection[]): Profile {
  const picked: Profile = { name: profile.name };
  if (sections.includes("filters") && profile.filters) picked.filters = profile.filters;
  if (sections.includes("action") && profile.action) picked.action = profile.action;
  if (sections.includes("move") && profile.move) picked.move = profile.move;
  if (sections.includes("rename") && profile.rename) picked.rename = profile.rename;
  return picked;
}

function toJson(profile: Profile) {
  const { filters } = profile;
  return {
    version: PROFILE_VERSION,
    name: profile.name,
    filters: filters && {
      recursive: filters.recursive,
      includePatterns: [...filters.includePatterns],
      excludePatterns: [...filters.excludePatterns],
      excludeFiles: filters.excludeFiles,
      excludeFolders: filters.excludeFolders,
      excludeSystemFiles: filters.excludeSystemFiles,
      isEmpty: filters.isEmpty,
      orphanCheck: filters.orphanCheck ? { partnerExtensions: [...filters.orphanCheck.partnerExtensions] } : null,
    },
    action: profile.action,
    move: profile.move && { targetPath: profile.move.targetPath },
    rename: profile.rename && {
      matchPattern: profile.rename.matchPattern,
      renamePattern: profile.rename.renamePattern,
    },
  };
}

/** The file content for `profile`; sections it does not hold are left out. */
export function serializeProfile(profile: Profile): string {
  return `${JSON.stringify(toJson(profile), null, 2)}\n`;
}

/** Whether both profiles hold the same sections with the same values (the name is not compared). */
export function sameSettings(a: Profile, b: Profile): boolean {
  return serializeProfile({ ...a, name: "" }) === serializeProfile({ ...b, name: "" });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readBoolean(obj: Record<string, unknown>, key: string, fallback: boolean, where: string): boolean {
  const value = obj[key];
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new Error(`"${where}.${key}" must be true or false`);
  return value;
}

function readString(obj: Record<string, unknown>, key: string, fallback: string, where: string): string {
  const value = obj[key];
  if (value === undefined) return fallback;
  if (typeof value !== "string") throw new Error(`"${where}.${key}" must be text`);
  return value;
}

function readStringList(obj: Record<string, unknown>, key: string, where: string): string[] {
  const value = obj[key];
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    throw new Error(`"${where}.${key}" must be a list of text`);
  }
  return value;
}

function readSection(json: Record<string, unknown>, key: ProfileSection): Record<string, unknown> | undefined {
  const value = json[key];
  if (value === undefined || value === null) return undefined;
  if (!isObject(value)) throw new Error(`"${key}" must be an object`);
  return value;
}

/**
 * Reads a profile file. Missing values inside a section get their defaults, unknown keys are ignored;
 * a value of the wrong type, or a file from a newer version, is an error.
 */
export function parseProfile(text: string): Profile {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("Not a valid profile file");
  }
  if (!isObject(json)) throw new Error("Not a valid profile file");

  const version = json.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    throw new Error('"version" is missing or invalid');
  }
  if (version > PROFILE_VERSION) throw new Error("Saved by a newer version of the app");

  const name = typeof json.name === "string" ? normalizeProfileName(json.name) : "";
  if (!name) throw new Error('"name" is missing');

  const profile: Profile = { name };

  const filters = readSection(json, "filters");
  if (filters) {
    const defaults = defaultFilters();
    const orphanCheck = filters.orphanCheck;
    if (orphanCheck !== undefined && orphanCheck !== null && !isObject(orphanCheck)) {
      throw new Error('"filters.orphanCheck" must be an object');
    }
    profile.filters = {
      recursive: readBoolean(filters, "recursive", false, "filters"),
      includePatterns: readStringList(filters, "includePatterns", "filters"),
      excludePatterns: readStringList(filters, "excludePatterns", "filters"),
      excludeFiles: readBoolean(filters, "excludeFiles", defaults.excludeFiles, "filters"),
      excludeFolders: readBoolean(filters, "excludeFolders", defaults.excludeFolders, "filters"),
      excludeSystemFiles: readBoolean(filters, "excludeSystemFiles", defaults.excludeSystemFiles, "filters"),
      isEmpty: readBoolean(filters, "isEmpty", defaults.isEmpty, "filters"),
    };
    if (isObject(orphanCheck)) {
      profile.filters.orphanCheck = {
        partnerExtensions: readStringList(orphanCheck, "partnerExtensions", "filters.orphanCheck"),
      };
      // the organizer never lists folders while looking for orphans
      profile.filters.excludeFolders = true;
    }
  }

  const action = json.action;
  if (action !== undefined && action !== null) {
    if (!ACTIONS.includes(action as Action)) throw new Error('"action" must be "delete", "move" or "rename"');
    profile.action = action as Action;
  }

  const move = readSection(json, "move");
  if (move) profile.move = { targetPath: readString(move, "targetPath", "", "move") };

  const rename = readSection(json, "rename");
  if (rename) {
    const defaults = defaultRenameConfig();
    profile.rename = {
      matchPattern: readString(rename, "matchPattern", defaults.matchPattern, "rename"),
      renamePattern: readString(rename, "renamePattern", defaults.renamePattern, "rename"),
    };
  }

  return profile;
}

/** The name as it is stored: trimmed, inner runs of whitespace collapsed. */
export function normalizeProfileName(name: string): string {
  return name.trim().replace(/\s+/g, " ");
}

/** Why `name` cannot be used as a profile name, or "" if it can. */
export function profileNameError(name: string): string {
  const normalized = normalizeProfileName(name);
  if (!normalized) return "Enter a name";
  if (normalized.length > MAX_PROFILE_NAME_LENGTH) return `At most ${MAX_PROFILE_NAME_LENGTH} characters`;
  return "";
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/**
 * The file a profile is stored in: its name with characters that file systems refuse replaced by `_`.
 * No leading dot (hidden file) and no trailing dot or space (dropped by Windows).
 */
export function profileFileName(name: string): string {
  let base = normalizeProfileName(name)
    .normalize("NFC")
    .replace(/[/\\:*?"<>|\u0000-\u001f\u007f]/g, "_")
    .replace(/^\./, "_")
    .replace(/[. ]+$/, "");
  if (!base) base = "profile";
  if (WINDOWS_RESERVED.test(base)) base += "_";
  return `${base}.json`;
}

/**
 * Key under which two file names count as the same file: macOS and Windows compare names without
 * regard to letter case, so "Videos.json" and "videos.json" would overwrite each other.
 */
export function fileNameKey(fileName: string): string {
  return fileName.normalize("NFC").toLowerCase();
}
