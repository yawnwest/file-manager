import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/path", () => ({
  appConfigDir: vi.fn(),
  join: vi.fn(async (...parts: string[]) => parts.join("/")),
}));

vi.mock("@tauri-apps/plugin-fs", () => ({
  exists: vi.fn(),
  mkdir: vi.fn(),
  readDir: vi.fn(),
  readTextFile: vi.fn(),
  remove: vi.fn(),
  rename: vi.fn(),
  writeTextFile: vi.fn(),
}));

import { appConfigDir } from "@tauri-apps/api/path";
import { exists, mkdir, readDir, readTextFile, remove, rename, writeTextFile } from "@tauri-apps/plugin-fs";
import { serializeProfile, type Profile } from "./organizer-profiles";
import { entryLabel, ProfileStore } from "./profiles.svelte";

const DIR = "/config/profiles";

type FakeDirEntry = Awaited<ReturnType<typeof readDir>>[number];

function file(name: string): FakeDirEntry {
  return { name, isFile: true, isDirectory: false, isSymlink: false };
}

/** Fake profile folder: file name → content */
let files: Map<string, string>;

describe("ProfileStore", () => {
  let store: ProfileStore;

  beforeEach(() => {
    files = new Map();
    vi.mocked(appConfigDir).mockResolvedValue("/config");
    vi.mocked(exists).mockImplementation(async () => files.size > 0);
    vi.mocked(readDir).mockImplementation(async () => [...files.keys()].map(file));
    vi.mocked(readTextFile).mockImplementation(async (path) => {
      const content = files.get(String(path).slice(DIR.length + 1));
      if (content === undefined) throw new Error("not found");
      return content;
    });
    vi.mocked(writeTextFile).mockImplementation(async (path, content) => {
      files.set(String(path).slice(DIR.length + 1), String(content));
    });
    vi.mocked(rename).mockImplementation(async (from, to) => {
      const name = String(from).slice(DIR.length + 1);
      files.set(String(to).slice(DIR.length + 1), files.get(name)!);
      files.delete(name);
    });
    vi.mocked(remove).mockImplementation(async (path) => {
      files.delete(String(path).slice(DIR.length + 1));
    });
    store = new ProfileStore();
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it("lives in a profiles folder inside the app's config folder", async () => {
    expect(await store.dir()).toBe(DIR);
  });

  it("lists nothing while the folder does not exist", async () => {
    await store.refresh();
    expect(store.entries).toEqual([]);
    expect(readDir).not.toHaveBeenCalled();
  });

  it("lists readable profiles sorted by name, letter case ignored", async () => {
    files.set("b.json", serializeProfile({ name: "beta" }));
    files.set("a.json", serializeProfile({ name: "Alpha" }));
    files.set("c.json", serializeProfile({ name: "Gamma", action: "move" }));
    await store.refresh();
    expect(store.entries.map(entryLabel)).toEqual(["Alpha", "beta", "Gamma"]);
    expect(store.find("c.json")?.profile).toEqual({ name: "Gamma", action: "move" });
  });

  it("lists an unreadable file with its error and skips files that are not .json", async () => {
    files.set("broken.json", "{");
    files.set("notes.txt", "hello");
    files.set("left.json.tmp", "{");
    await store.refresh();
    expect(store.entries).toEqual([{ fileName: "broken.json", profile: null, error: "Not a valid profile file" }]);
    expect(entryLabel(store.entries[0])).toBe("broken");
  });

  it("saves through a temporary file into the file named after the profile", async () => {
    const profile: Profile = { name: "Video cleanup", action: "rename" };
    const fileName = await store.save(profile);
    expect(fileName).toBe("Video cleanup.json");
    expect(mkdir).toHaveBeenCalledWith(DIR, { recursive: true });
    expect(writeTextFile).toHaveBeenCalledWith(`${DIR}/Video cleanup.json.tmp`, serializeProfile(profile));
    expect(rename).toHaveBeenCalledWith(`${DIR}/Video cleanup.json.tmp`, `${DIR}/Video cleanup.json`);
    expect(store.find("Video cleanup.json")?.profile).toEqual(profile);
  });

  it("saves into a given file name, overwriting it", async () => {
    files.set("old.json", serializeProfile({ name: "Old" }));
    await store.save({ name: "Renamed", action: "delete" }, "old.json");
    expect([...files.keys()]).toEqual(["old.json"]);
    expect(store.find("old.json")?.profile?.name).toBe("Renamed");
  });

  it("keeps the old file when writing fails", async () => {
    files.set("Keep.json", serializeProfile({ name: "Keep" }));
    vi.mocked(writeTextFile).mockRejectedValue(new Error("disk full"));
    await expect(store.save({ name: "Keep", action: "move" })).rejects.toThrow("disk full");
    expect(rename).not.toHaveBeenCalled();
    expect(files.get("Keep.json")).toBe(serializeProfile({ name: "Keep" }));
  });

  it("finds the entry a new name would overwrite, letter case ignored", async () => {
    files.set("Videos.json", serializeProfile({ name: "Videos" }));
    await store.refresh();
    expect(store.conflict("videos")?.fileName).toBe("Videos.json");
    expect(store.conflict("Fotos")).toBeUndefined();
  });

  it("deletes a profile file", async () => {
    files.set("a.json", serializeProfile({ name: "A" }));
    files.set("b.json", serializeProfile({ name: "B" }));
    await store.refresh();
    await store.delete("a.json");
    expect(remove).toHaveBeenCalledWith(`${DIR}/a.json`);
    expect(store.entries.map(entryLabel)).toEqual(["B"]);
  });
});
