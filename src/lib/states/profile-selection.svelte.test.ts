// @vitest-environment jsdom
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-fs", () => ({
  exists: vi.fn(),
  lstat: vi.fn(),
  mkdir: vi.fn(),
  readDir: vi.fn(),
  readTextFile: vi.fn(),
  remove: vi.fn(),
  rename: vi.fn(),
  stat: vi.fn(),
  writeTextFile: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

vi.mock("@tauri-apps/api/path", () => ({
  appConfigDir: vi.fn(async () => "/config"),
  join: vi.fn(async (...parts: string[]) => parts.join("/")),
}));

import { exists, readDir, readTextFile, remove, rename, writeTextFile } from "@tauri-apps/plugin-fs";
import { Organizer } from "./organizer.svelte";
import { parseProfile, serializeProfile, type Profile } from "./organizer-profiles";
import { ProfileSelection } from "./profile-selection.svelte";

const DIR = "/config/profiles";

type FakeDirEntry = Awaited<ReturnType<typeof readDir>>[number];

/** Fake profile folder: file name → content */
let files: Map<string, string>;

function nameIn(path: string | URL) {
  return String(path).slice(DIR.length + 1);
}

const VIDEOS: Profile = {
  name: "Videos",
  filters: {
    recursive: true,
    includePatterns: ["*.mp4"],
    excludePatterns: [],
    excludeFiles: false,
    excludeFolders: true,
    excludeSystemFiles: true,
    isEmpty: false,
  },
  action: "rename",
  rename: { matchPattern: "(?<n>.*)", renamePattern: "$<n> [$<length>]" },
};

describe("ProfileSelection", () => {
  let organizer: Organizer;
  let selection: ProfileSelection;
  let confirm: ReturnType<typeof vi.fn<(message: string, title: string) => Promise<boolean>>>;

  beforeEach(async () => {
    files = new Map();
    vi.mocked(exists).mockImplementation(async (path) => String(path) === DIR && files.size > 0);
    vi.mocked(readDir).mockImplementation(async () =>
      [...files.keys()].map((name): FakeDirEntry => ({ name, isFile: true, isDirectory: false, isSymlink: false })),
    );
    vi.mocked(readTextFile).mockImplementation(async (path) => {
      const content = files.get(nameIn(path));
      if (content === undefined) throw new Error("not found");
      return content;
    });
    vi.mocked(writeTextFile).mockImplementation(async (path, content) => {
      files.set(nameIn(path), String(content));
    });
    vi.mocked(rename).mockImplementation(async (from, to) => {
      files.set(nameIn(to), files.get(nameIn(from))!);
      files.delete(nameIn(from));
    });
    vi.mocked(remove).mockImplementation(async (path) => {
      files.delete(nameIn(path));
    });

    files.set("Videos.json", serializeProfile(VIDEOS));
    files.set(
      "Only filters.json",
      serializeProfile({ name: "Only filters", filters: { ...VIDEOS.filters!, isEmpty: true } }),
    );
    files.set("broken.json", "{");

    organizer = new Organizer();
    confirm = vi.fn(async () => true);
    selection = new ProfileSelection(organizer, confirm);
    await selection.refresh();
  });

  afterEach(() => {
    organizer.cleanup();
    vi.clearAllMocks();
  });

  function saved(fileName: string): Profile {
    return parseProfile(files.get(fileName)!);
  }

  describe("refresh", () => {
    it("shows a profile folder that cannot be read as error", async () => {
      vi.mocked(readDir).mockRejectedValue(new Error("permission denied"));
      await selection.refresh();
      expect(selection.error).toBe("permission denied");
      expect(selection.busy).toBe(false);
    });
  });

  describe("select", () => {
    it("loads the profile into the organizer and marks it as loaded", () => {
      selection.select("Videos.json");
      expect(selection.selectedProfile?.name).toBe("Videos");
      expect(organizer.filters.includePatterns).toEqual(["*.mp4"]);
      expect(organizer.scanConfig.recursive).toBe(true);
      expect(organizer.action).toBe("rename");
      expect(organizer.renameConfig.renamePattern).toBe("$<n> [$<length>]");
    });

    it("with no profile only deselects and keeps the settings", () => {
      selection.select("Videos.json");
      selection.select("");
      expect(selection.selectedEntry).toBeUndefined();
      expect(organizer.filters.includePatterns).toEqual(["*.mp4"]);
    });

    it("does not load an unreadable profile", () => {
      selection.select("broken.json");
      expect(selection.selectedEntry).toBeUndefined();
      expect(organizer.filters.includePatterns).toEqual([]);
    });

    it("does nothing while an operation runs", () => {
      vi.spyOn(organizer, "isExecuting", "get").mockReturnValue(true);
      selection.select("Videos.json");
      expect(selection.selectedEntry).toBeUndefined();
      expect(organizer.filters.includePatterns).toEqual([]);
    });
  });

  describe("dirty", () => {
    it("is off with no profile loaded", () => {
      organizer.filters.isEmpty = true;
      expect(selection.dirty).toBe(false);
    });

    it("is off right after loading", async () => {
      selection.select("Videos.json");
      await tick();
      expect(selection.dirty).toBe(false);
    });

    it("is off right after loading a profile with Move and an orphan check", async () => {
      files.set(
        "Orphans.json",
        serializeProfile({
          name: "Orphans",
          filters: { ...VIDEOS.filters!, orphanCheck: { partnerExtensions: ["jpg", "heic"] } },
          action: "move",
          move: { targetPath: "/Volumes/Archive" },
        }),
      );
      await selection.refresh();
      selection.select("Orphans.json");
      await tick();
      expect(selection.dirty).toBe(false);
    });

    it("turns on when a setting of the profile changes and off when it is changed back", () => {
      selection.select("Videos.json");
      organizer.renameConfig.matchPattern = "x";
      expect(selection.dirty).toBe(true);
      organizer.renameConfig.matchPattern = "(?<n>.*)";
      expect(selection.dirty).toBe(false);
    });

    it("stays off when a setting outside the profile's sections changes", () => {
      selection.select("Only filters.json");
      organizer.renameConfig.matchPattern = "x";
      organizer.action = "rename";
      expect(selection.dirty).toBe(false);
    });
  });

  describe("revert", () => {
    it("sets the profile's sections back to the saved values", () => {
      selection.select("Videos.json");
      organizer.filters.includePatterns = ["*.mkv"];
      organizer.action = "delete";
      selection.revert();
      expect(organizer.filters.includePatterns).toEqual(["*.mp4"]);
      expect(organizer.action).toBe("rename");
      expect(selection.dirty).toBe(false);
    });
  });

  describe("save", () => {
    it("overwrites the loaded profile with the current settings of its sections after asking", async () => {
      selection.select("Only filters.json");
      organizer.filters.includePatterns = ["*.mkv"];
      organizer.action = "move";
      await selection.save();
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining('"Only filters"'), "Save profile");
      expect(saved("Only filters.json")).toEqual({
        name: "Only filters",
        filters: expect.objectContaining({ includePatterns: ["*.mkv"] }),
      });
      expect(selection.dirty).toBe(false);
    });

    it("leaves the file alone when the user declines", async () => {
      const before = files.get("Videos.json");
      selection.select("Videos.json");
      organizer.filters.includePatterns = ["*.mkv"];
      confirm.mockResolvedValue(false);
      await selection.save();
      expect(files.get("Videos.json")).toBe(before);
      expect(selection.dirty).toBe(true);
    });

    it("does nothing with no profile loaded", async () => {
      await selection.save();
      expect(confirm).not.toHaveBeenCalled();
      expect(writeTextFile).not.toHaveBeenCalled();
    });

    it("shows a failed write as error and is no longer busy", async () => {
      selection.select("Videos.json");
      vi.mocked(writeTextFile).mockRejectedValue(new Error("disk full"));
      await selection.save();
      expect(selection.error).toBe("disk full");
      expect(selection.busy).toBe(false);
    });
  });

  describe("saveAs", () => {
    it("saves the chosen sections that matter for the action and loads the new profile", async () => {
      organizer.action = "delete";
      organizer.moveConfig.targetPath = "/somewhere";
      organizer.filters.isEmpty = true;
      expect(await selection.saveAs("  Empty   folders ", ["filters", "action", "move", "rename"])).toBe(true);
      expect(confirm).not.toHaveBeenCalled();
      expect(saved("Empty folders.json")).toEqual({
        name: "Empty folders",
        filters: expect.objectContaining({ isEmpty: true }),
        action: "delete",
      });
      expect(selection.selectedEntry?.fileName).toBe("Empty folders.json");
    });

    it("leaves out sections that were not chosen", async () => {
      organizer.action = "rename";
      await selection.saveAs("Just rename", ["rename"]);
      expect(Object.keys(saved("Just rename.json"))).toEqual(["name", "rename"]);
    });

    it("asks before it replaces a profile, matching the name without regard to letter case", async () => {
      expect(await selection.saveAs("videos", ["filters"])).toBe(true);
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining('"Videos"'), "Profile exists");
      expect([...files.keys()].filter((f) => f.toLowerCase() === "videos.json")).toEqual(["Videos.json"]);
      expect(saved("Videos.json")).toEqual({ name: "videos", filters: expect.any(Object) });
    });

    it("keeps the existing profile when the user declines", async () => {
      const before = files.get("Videos.json");
      confirm.mockResolvedValue(false);
      expect(await selection.saveAs("Videos", ["filters"])).toBe(false);
      expect(files.get("Videos.json")).toBe(before);
      expect(selection.selectedEntry).toBeUndefined();
    });

    it.each([
      ["a blank name", "   ", ["filters"] as const],
      ["no section", "New", [] as const],
      ["only sections the action does not use", "New", ["move", "rename"] as const],
    ])("refuses %s", async (_, name, sections) => {
      organizer.action = "delete";
      expect(await selection.saveAs(name, sections)).toBe(false);
      expect(writeTextFile).not.toHaveBeenCalled();
    });
  });

  describe("delete", () => {
    it("deletes the loaded profile after asking and keeps the settings", async () => {
      selection.select("Videos.json");
      await selection.delete();
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining('"Videos"'), "Delete profile");
      expect(files.has("Videos.json")).toBe(false);
      expect(selection.selectedEntry).toBeUndefined();
      expect(organizer.filters.includePatterns).toEqual(["*.mp4"]);
    });

    it("keeps the profile when the user declines", async () => {
      selection.select("Videos.json");
      confirm.mockResolvedValue(false);
      await selection.delete();
      expect(files.has("Videos.json")).toBe(true);
      expect(selection.selectedEntry?.fileName).toBe("Videos.json");
    });
  });
});
