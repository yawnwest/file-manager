import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/path", () => ({
  appConfigDir: vi.fn(async () => "/config"),
  join: vi.fn(async (...parts: string[]) => parts.join("/")),
}));

vi.mock("@tauri-apps/plugin-fs", () => ({
  mkdir: vi.fn(),
  readTextFile: vi.fn(),
  rename: vi.fn(),
  writeTextFile: vi.fn(),
}));

import { mkdir, readTextFile, rename, writeTextFile } from "@tauri-apps/plugin-fs";
import { parseWatcherSettings, SETTINGS_FILE, WatcherSettingsStore } from "./watcher-settings";

describe("parseWatcherSettings", () => {
  it("reads the folder", () => {
    expect(parseWatcherSettings('{"folder":"/videos"}')).toEqual({ folder: "/videos" });
  });

  it("gives no folder for broken or foreign content", () => {
    expect(parseWatcherSettings("not json")).toEqual({ folder: "" });
    expect(parseWatcherSettings("null")).toEqual({ folder: "" });
    expect(parseWatcherSettings('{"folder":42}')).toEqual({ folder: "" });
  });
});

describe("WatcherSettingsStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("loads the saved folder", async () => {
    vi.mocked(readTextFile).mockResolvedValue('{"folder":"/videos"}');
    expect(await new WatcherSettingsStore().loadFolder()).toBe("/videos");
    expect(readTextFile).toHaveBeenCalledWith("/config/watcher.json");
  });

  it("loads no folder when nothing was saved yet", async () => {
    vi.mocked(readTextFile).mockRejectedValue(new Error("No such file"));
    expect(await new WatcherSettingsStore().loadFolder()).toBe("");
  });

  it("saves the folder through a temporary file", async () => {
    await new WatcherSettingsStore().saveFolder("/videos");
    expect(mkdir).toHaveBeenCalledWith("/config", { recursive: true });
    expect(writeTextFile).toHaveBeenCalledWith("/config/watcher.json.tmp", expect.any(String));
    expect(parseWatcherSettings(vi.mocked(writeTextFile).mock.calls[0][1] as string)).toEqual({ folder: "/videos" });
    expect(rename).toHaveBeenCalledWith("/config/watcher.json.tmp", "/config/watcher.json");
  });
});

describe("capabilities", () => {
  it("allow writing the settings file and its temporary file", () => {
    const file = new URL("../../../src-tauri/capabilities/default.json", import.meta.url);
    const capabilities = JSON.parse(readFileSync(file, "utf8")) as {
      permissions: (string | { identifier: string; allow?: { path: string }[] })[];
    };
    const writable = capabilities.permissions
      .filter((p) => typeof p === "object" && p.identifier === "fs:allow-write-text-file")
      .flatMap((p) => (typeof p === "object" ? (p.allow ?? []) : []))
      .map((a) => a.path);
    expect(writable).toContain(`$APPCONFIG/${SETTINGS_FILE}`);
    expect(writable).toContain(`$APPCONFIG/${SETTINGS_FILE}.tmp`);
  });
});
