import { readDir } from "@tauri-apps/plugin-fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { compileGlob, isEntryEmpty } from "./organizer-filters";
import { scanFolder, sortEntries, type ScanOptions } from "./organizer-scan";
import type { Entry, FilterConfig } from "./organizer-types";

vi.mock("@tauri-apps/plugin-fs", () => ({ readDir: vi.fn(), stat: vi.fn() }));
vi.mock("./organizer-filters", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./organizer-filters")>();
  return { ...mod, isEntryEmpty: vi.fn() };
});

const mockReadDir = vi.mocked(readDir);

type FakeDirEntry = Awaited<ReturnType<typeof readDir>>[number];
const file = (name: string): FakeDirEntry => ({ name, isFile: true, isDirectory: false, isSymlink: false });
const folder = (name: string): FakeDirEntry => ({ name, isFile: false, isDirectory: true, isSymlink: false });

/** Folder contents by full path; a missing path cannot be read */
function tree(folders: Record<string, FakeDirEntry[]>) {
  mockReadDir.mockImplementation(async (p) => {
    const children = folders[String(p)];
    if (!children) throw new Error("cannot read");
    return children;
  });
}

function options(overrides: Partial<ScanOptions> = {}, filters: Partial<FilterConfig> = {}): ScanOptions {
  return {
    dir: "/root",
    recursive: true,
    filters: {
      includePatterns: [],
      excludePatterns: [],
      excludeFiles: false,
      excludeFolders: false,
      excludeSystemFiles: false,
      isEmpty: false,
      ...filters,
    },
    patterns: { include: [], exclude: [] },
    isStale: () => false,
    onProgress: () => {},
    ...overrides,
  };
}

const paths = (entries: readonly Entry[] | null) => entries?.map((e) => e.path);

describe("scanFolder", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(isEntryEmpty).mockResolvedValue(false);
  });

  it("lists a folder before its contents", async () => {
    tree({ "/root": [folder("dir"), file("a.txt")], "/root/dir": [file("b.txt")] });
    expect(paths(await scanFolder(options()))).toEqual(["dir", "dir/b.txt", "a.txt"]);
  });

  it("does not go into folders unless recursive", async () => {
    tree({ "/root": [folder("dir")], "/root/dir": [file("b.txt")] });
    expect(paths(await scanFolder(options({ recursive: false })))).toEqual(["dir"]);
  });

  it("throws when the folder itself cannot be read, but skips a subfolder that cannot", async () => {
    tree({});
    await expect(scanFolder(options())).rejects.toThrow("cannot read");

    tree({ "/root": [folder("locked"), file("a.txt")] });
    expect(paths(await scanFolder(options()))).toEqual(["locked", "a.txt"]);
  });

  it("marks a folder whose contents an exclude pattern hides", async () => {
    tree({ "/root": [folder("dir")], "/root/dir": [file("keep.txt"), file("skip.tmp")] });
    const found = await scanFolder(options({ patterns: { include: [], exclude: [compileGlob("*.tmp")] } }));
    expect(found).toEqual([
      { path: "dir", isFile: false, ignored: false, containsExcluded: true },
      { path: "dir/keep.txt", isFile: true, ignored: false },
    ]);
  });

  it("with Is empty, lists a folder whose contents are all listed, system files aside", async () => {
    vi.mocked(isEntryEmpty).mockImplementation(async (p) => String(p).endsWith("empty.txt"));
    tree({
      "/root": [folder("gone"), folder("kept")],
      "/root/gone": [file("empty.txt"), file(".DS_Store")],
      "/root/kept": [file("empty.txt"), file("full.txt")],
    });
    const found = await scanFolder(options({}, { isEmpty: true }));
    expect(paths(found)).toEqual(["gone", "gone/empty.txt", "kept/empty.txt"]);
  });

  it("reports progress every 200 entries with what it found so far", async () => {
    tree({ "/root": Array.from({ length: 450 }, (_, i) => file(`f${i}.txt`)) });
    const reports: number[] = [];
    await scanFolder(options({ onProgress: (found) => reports.push(found.length) }));
    expect(reports).toEqual([200, 400]);
  });

  it("stops and returns null once a newer scan replaced it, without reporting progress any more", async () => {
    tree({
      "/root": [folder("dir"), ...Array.from({ length: 300 }, (_, i) => file(`f${i}.txt`))],
      "/root/dir": [file("b.txt")],
    });
    let stale = false;
    mockReadDir.mockImplementationOnce(async () => {
      // the user changes the folder while the first listing is read
      stale = true;
      return [folder("dir"), ...Array.from({ length: 300 }, (_, i) => file(`f${i}.txt`))];
    });
    const onProgress = vi.fn();
    expect(await scanFolder(options({ isStale: () => stale, onProgress }))).toBeNull();
    expect(onProgress).not.toHaveBeenCalled();
    expect(mockReadDir).toHaveBeenCalledTimes(1);
  });
});

describe("sortEntries", () => {
  it("sorts case-insensitively and numbers by value, without changing the input", () => {
    const entries = ["img10.jpg", "B.jpg", "img2.jpg", "a.jpg"].map((path) => ({ path, isFile: true, ignored: false }));
    expect(paths(sortEntries(entries))).toEqual(["a.jpg", "B.jpg", "img2.jpg", "img10.jpg"]);
    expect(entries[0].path).toBe("img10.jpg");
  });
});
