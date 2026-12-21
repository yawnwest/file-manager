// @vitest-environment jsdom
import { flushSync, tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-fs", () => ({
  stat: vi.fn(),
  readDir: vi.fn(),
  exists: vi.fn(),
  lstat: vi.fn(),
  rename: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("./organizer-filters", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./organizer-filters")>();
  return { ...mod, isEntryEmpty: vi.fn() };
});

import { invoke } from "@tauri-apps/api/core";
import { exists, lstat, readDir, rename, stat } from "@tauri-apps/plugin-fs";
import { isEntryEmpty } from "./organizer-filters";
import { home } from "./home.svelte";
import { Organizer } from "./organizer.svelte";

const mockStat = vi.mocked(stat);
const mockReadDir = vi.mocked(readDir);
const mockIsEntryEmpty = vi.mocked(isEntryEmpty);
const mockExists = vi.mocked(exists);
const mockInvoke = vi.mocked(invoke);

type FakeDirEntry = Awaited<ReturnType<typeof readDir>>[number];

function file(name: string): FakeDirEntry {
  return { name, isFile: true, isDirectory: false, isSymlink: false };
}

function folder(name: string): FakeDirEntry {
  return { name, isFile: false, isDirectory: true, isSymlink: false };
}

const DIRECTORY = { isDirectory: true } as Awaited<ReturnType<typeof stat>>;
const REGULAR_FILE = { isDirectory: false } as Awaited<ReturnType<typeof stat>>;

describe("Organizer", () => {
  let organizer: Organizer;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    mockStat.mockResolvedValue(DIRECTORY);
    mockReadDir.mockResolvedValue([]);
    mockIsEntryEmpty.mockResolvedValue(false);
    vi.mocked(lstat).mockRejectedValue(new Error("No such file or directory"));
    organizer = new Organizer();
    await tick();
  });

  afterEach(() => {
    organizer.cleanup();
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  async function drainAsync(ms = 300) {
    await vi.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 20; i++) await tick();
  }

  async function triggerScan(path = "/test") {
    organizer.path = path;
    await tick(); // let $effect run
    await drainAsync();
  }

  describe("renamePatternError", () => {
    it("is empty with no match pattern", () => {
      expect(organizer.renamePatternError).toBe("");
    });

    it("is empty for a valid regex", () => {
      organizer.renameConfig.matchPattern = "(\\w+)";
      flushSync();
      expect(organizer.renamePatternError).toBe("");
    });

    it("reports syntax error for invalid regex", () => {
      organizer.renameConfig.matchPattern = "[invalid";
      flushSync();
      expect(organizer.renamePatternError).not.toBe("");
    });

    it("names a group name used twice instead of the engine's message", () => {
      organizer.renameConfig.matchPattern = "(?<episode>S\\d\\dE\\d\\d)(?<episode>S\\d\\dE\\d\\d)";
      flushSync();
      expect(organizer.renamePatternError).toBe('The group name "episode" is used more than once');
    });

    it("reports unsafe patterns", () => {
      organizer.renameConfig.matchPattern = "(a+)+";
      flushSync();
      expect(organizer.renamePatternError).toBe("Pattern may cause performance issues");
    });
  });

  describe("isExecuting", () => {
    it("is false when idle", () => {
      expect(organizer.isExecuting).toBe(false);
    });
  });

  describe("scan", () => {
    it("starts with empty entries and idle state", () => {
      expect(organizer.entries).toEqual([]);
      expect(organizer.state).toBe("idle");
    });

    it("keeps the path as typed, so a bound input does not lose a typed slash", () => {
      organizer.path = "/";
      expect(organizer.path).toBe("/");
      organizer.path = "/Users/";
      expect(organizer.path).toBe("/Users/");
    });

    it("scans and executes without the trailing slash of the typed path", async () => {
      mockReadDir.mockResolvedValue([file("a.txt")]);
      await triggerScan("/test//");
      expect(mockReadDir).toHaveBeenCalledWith("/test");
      expect(organizer.entries.map((e) => e.path)).toEqual(["a.txt"]);

      mockExists.mockResolvedValue(true);
      await organizer.deleteAll();
      expect(mockInvoke).toHaveBeenCalledWith("move_to_trash", { paths: ["/test/a.txt"] });
    });

    it("sets pathError when stat throws", async () => {
      mockStat.mockRejectedValue(new Error("no such file"));
      await triggerScan();
      expect(organizer.pathError).toBe("no such file");
      expect(organizer.entries).toEqual([]);
    });

    it("sets pathError when path is not a directory", async () => {
      mockStat.mockResolvedValue(REGULAR_FILE);
      await triggerScan();
      expect(organizer.pathError).toBe("Path is not a directory");
    });

    it("clears pathError on subsequent successful scan", async () => {
      mockStat.mockRejectedValueOnce(new Error("fail"));
      await triggerScan("/bad");
      expect(organizer.pathError).not.toBe("");

      mockStat.mockResolvedValue(DIRECTORY);
      await triggerScan("/good");
      expect(organizer.pathError).toBe("");
    });

    it("populates entries from readDir", async () => {
      mockReadDir.mockResolvedValue([file("foo.txt"), folder("bar")]);
      await triggerScan();
      expect(organizer.entries).toEqual([
        { path: "bar", isFile: false, ignored: false },
        { path: "foo.txt", isFile: true, ignored: false },
      ]);
    });

    it("sorts entries by path and name", async () => {
      mockReadDir.mockResolvedValue([file("zeta.txt"), folder("alpha"), file("beta.txt"), file("alpha.txt")]);
      await triggerScan();
      expect(organizer.entries.map((entry) => entry.path)).toEqual(["alpha", "alpha.txt", "beta.txt", "zeta.txt"]);
    });

    it("state is idle after scan completes", async () => {
      await triggerScan();
      expect(organizer.state).toBe("idle");
    });

    it("excludes files when excludeFiles is set", async () => {
      organizer.filters.excludeFiles = true;
      mockReadDir.mockResolvedValue([file("foo.txt"), folder("bar")]);
      await triggerScan();
      expect(organizer.entries.map((e) => e.path)).toEqual(["bar"]);
    });

    it("excludes folders when excludeFolders is set", async () => {
      organizer.filters.excludeFolders = true;
      mockReadDir.mockResolvedValue([file("foo.txt"), folder("bar")]);
      await triggerScan();
      expect(organizer.entries.map((e) => e.path)).toEqual(["foo.txt"]);
    });

    it("filters by include pattern", async () => {
      organizer.filters.includePatterns = ["*.ts"];
      mockReadDir.mockResolvedValue([file("foo.ts"), file("bar.js")]);
      await triggerScan();
      expect(organizer.entries.map((e) => e.path)).toEqual(["foo.ts"]);
    });

    it("filters out excluded patterns", async () => {
      organizer.filters.excludePatterns = ["*.tmp"];
      mockReadDir.mockResolvedValue([file("foo.ts"), file("bar.tmp")]);
      await triggerScan();
      expect(organizer.entries.map((e) => e.path)).toEqual(["foo.ts"]);
    });

    it("excludes system files by default", async () => {
      mockReadDir.mockResolvedValue([file(".DS_Store"), file("foo.txt")]);
      await triggerScan();
      expect(organizer.entries.map((e) => e.path)).toEqual(["foo.txt"]);
    });

    it("excludes AppleDouble ._ files by default", async () => {
      mockReadDir.mockResolvedValue([file("._foo.txt"), file("foo.txt")]);
      await triggerScan();
      expect(organizer.entries.map((e) => e.path)).toEqual(["foo.txt"]);
    });

    it("includes system files when excludeSystemFiles is off", async () => {
      organizer.filters.excludeSystemFiles = false;
      mockReadDir.mockResolvedValue([file(".DS_Store"), file("foo.txt")]);
      await triggerScan();
      expect(organizer.entries.map((e) => e.path)).toContain(".DS_Store");
    });

    it("filters to only empty files when isEmpty is set", async () => {
      organizer.filters.isEmpty = true;
      mockReadDir.mockResolvedValue([file("empty.txt"), file("full.txt")]);
      mockIsEntryEmpty.mockImplementation(async (path) => String(path).includes("empty"));
      await triggerScan();
      expect(organizer.entries.map((e) => e.path)).toEqual(["empty.txt"]);
    });

    it("entryCount and activeCount reflect all entries", async () => {
      mockReadDir.mockResolvedValue([file("a.txt"), file("b.txt"), folder("c")]);
      await triggerScan();
      expect(organizer.entryCount).toBe(3);
      expect(organizer.activeCount).toBe(3);
    });
  });

  describe("symlinks", () => {
    function symlink(name: string): FakeDirEntry {
      // readDir does not follow links: a symlink is neither file nor directory
      return { name, isFile: false, isDirectory: false, isSymlink: true };
    }

    beforeEach(() => {
      mockStat.mockImplementation(async (p) => {
        if (String(p) === "/test/dangling.jpg") throw new Error("No such file or directory");
        return String(p) === "/test/link.jpg" ? REGULAR_FILE : DIRECTORY;
      });
    });

    it("treats a symlink to a file as a file", async () => {
      organizer.renameConfig.matchPattern = ".*";
      organizer.renameConfig.renamePattern = "$<filename>_x";
      flushSync();
      organizer.filters.excludeFolders = true;
      mockReadDir.mockResolvedValue([symlink("link.jpg")]);
      await triggerScan();

      expect(organizer.entries).toEqual([{ path: "link.jpg", isFile: true, ignored: false }]);
      expect(organizer.previewName(organizer.entries[0])).toBe("link_x.jpg");
    });

    it("treats a dangling symlink as a file", async () => {
      mockReadDir.mockResolvedValue([symlink("dangling.jpg")]);
      await triggerScan();

      expect(organizer.entries).toEqual([{ path: "dangling.jpg", isFile: true, ignored: false }]);
    });

    describe("dangling symlink (exists() follows the link and reports false)", () => {
      beforeEach(async () => {
        mockReadDir.mockResolvedValue([symlink("dangling.jpg")]);
        mockExists.mockResolvedValue(false);
        vi.mocked(lstat).mockImplementation(async (p) => {
          if (String(p) === "/test/dangling.jpg") return { isSymlink: true } as Awaited<ReturnType<typeof lstat>>;
          throw new Error("No such file or directory");
        });
        mockInvoke.mockResolvedValue(undefined);
        await triggerScan();
      });

      it("is deleted", async () => {
        await organizer.deleteAll();
        expect(mockInvoke).toHaveBeenCalledWith("move_to_trash", { paths: ["/test/dangling.jpg"] });
      });

      it("is renamed", async () => {
        organizer.renameConfig.matchPattern = ".*";
        organizer.renameConfig.renamePattern = "$<filename>_x";
        flushSync();
        vi.mocked(rename).mockResolvedValue(undefined);
        await organizer.renameAll();
        expect(vi.mocked(rename)).toHaveBeenCalledWith("/test/dangling.jpg", "/test/dangling_x.jpg");
      });

      it("is moved", async () => {
        organizer.moveConfig.targetPath = "/target";
        await tick();
        await drainAsync();
        await organizer.moveAll();
        expect(mockInvoke).toHaveBeenCalledWith("move_file", {
          from: "/test/dangling.jpg",
          to: "/target/dangling.jpg",
        });
      });

      it("is never replaced as the target of a rename", async () => {
        mockReadDir.mockResolvedValue([file("a.jpg"), symlink("dangling.jpg")]);
        await triggerScan(""); // a scan of the same path again would not start
        await triggerScan();
        expect(organizer.entries.map((e) => e.path)).toEqual(["a.jpg", "dangling.jpg"]);
        organizer.renameConfig.matchPattern = "^a";
        organizer.renameConfig.renamePattern = "dangling";
        flushSync();
        mockExists.mockImplementation(async (p) => String(p) === "/test/a.jpg");

        await organizer.renameAll();

        expect(vi.mocked(rename)).not.toHaveBeenCalled();
        expect(organizer.entries.find((e) => e.path === "a.jpg")!.status).toMatchObject({ ok: false });
      });
    });

    it("treats a symlink to a folder as a folder without scanning into it", async () => {
      organizer.scanConfig.recursive = true;
      mockReadDir.mockResolvedValue([symlink("linked-dir")]);
      await triggerScan();

      expect(organizer.entries).toEqual([{ path: "linked-dir", isFile: false, ignored: false }]);
      expect(mockReadDir).toHaveBeenCalledTimes(1);
    });
  });

  describe("operations and scans", () => {
    beforeEach(async () => {
      mockExists.mockResolvedValue(true);
      mockInvoke.mockResolvedValue(undefined);
      mockReadDir.mockResolvedValue([file("a.txt"), file("b.txt")]);
      await triggerScan();
    });

    it("does not delete while a rescan for changed filters is still pending", async () => {
      organizer.filters.excludePatterns = ["a.txt"];
      await tick(); // the rescan is scheduled, the list still shows a.txt

      await organizer.deleteAll();

      expect(mockInvoke).not.toHaveBeenCalledWith("move_to_trash", expect.anything());
      expect(organizer.canExecute).toBe(false);
      await drainAsync();
      expect(organizer.canExecute).toBe(true);
      expect(organizer.entries.map((e) => e.path)).toEqual(["b.txt"]);
    });

    it("does not let a scan take over while an operation runs", async () => {
      let finishExists!: (v: boolean) => void;
      mockExists.mockReturnValueOnce(new Promise((res) => (finishExists = res)));
      const deleting = organizer.deleteAll();
      await Promise.resolve();

      organizer.reload();
      await drainAsync(0);
      expect(organizer.state).toBe("deleting");

      finishExists(true);
      await deleting;
      expect(organizer.state).toBe("done");
      expect(organizer.entries.map((e) => e.status?.ok)).toEqual([true, true]);
    });
  });

  describe("video durations", () => {
    it("does not reuse a length from the previous folder for a file with the same name", async () => {
      organizer.renameConfig.matchPattern = "(?<stem>.+)\\.mp4";
      organizer.renameConfig.renamePattern = "$<stem>_$<length>";
      flushSync();
      mockReadDir.mockResolvedValue([file("clip.mp4")]);
      let finishOldProbe!: (seconds: number) => void;
      mockInvoke.mockImplementation(async (cmd, args) => {
        if (cmd !== "get_video_duration") return undefined;
        const { path } = args as { path: string };
        if (path === "/a/clip.mp4") return new Promise<number>((res) => (finishOldProbe = res));
        if (path === "/b/clip.mp4") return 120;
        throw new Error(`unexpected ${path}`);
      });

      await triggerScan("/a"); // ffprobe for /a/clip.mp4 is still running...
      await triggerScan("/b"); // ...when the user switches folders
      finishOldProbe(600);
      await drainAsync(0);

      expect(mockInvoke).toHaveBeenCalledWith("get_video_duration", { path: "/b/clip.mp4" });
      expect(organizer.durationCache.get("clip.mp4")).toBe("00-02-00");
      expect(organizer.previewName(organizer.entries[0])).toBe("clip_[[00-02-00]].mp4");
    });
  });

  describe("renaming with $<length>", () => {
    it("puts each video's length into its new name and leaves other files alone", async () => {
      organizer.renameConfig.matchPattern = "(?<stem>[^.]+)";
      organizer.renameConfig.renamePattern = "$<stem>_$<length>";
      flushSync();
      mockReadDir.mockResolvedValue([file("a.mp4"), file("b.mov"), file("notes.txt")]);
      mockExists.mockImplementation(async (p) => ["/test/a.mp4", "/test/b.mov"].includes(String(p)));
      mockInvoke.mockImplementation(async (cmd, args) => {
        if (cmd !== "get_video_duration") return undefined;
        return (args as { path: string }).path === "/test/a.mp4" ? 61 : 3600;
      });
      vi.mocked(rename).mockResolvedValue(undefined);
      await triggerScan();

      await organizer.renameAll();

      expect(vi.mocked(rename).mock.calls).toEqual([
        ["/test/a.mp4", "/test/a_[[00-01-01]].mp4"],
        ["/test/b.mov", "/test/b_[[01-00-00]].mov"],
      ]);
      expect(organizer.entries.find((e) => e.path === "notes.txt")!.status).toBeUndefined();
    });
  });

  describe("reading video lengths", () => {
    it("runs only a few ffprobe processes at a time, however many videos are listed", async () => {
      const names = Array.from({ length: 30 }, (_, i) => `v${i}.mp4`);
      mockReadDir.mockResolvedValue(names.map(file));
      let running = 0;
      let maxRunning = 0;
      mockInvoke.mockImplementation(async (cmd) => {
        if (cmd !== "get_video_duration") return undefined;
        maxRunning = Math.max(maxRunning, ++running);
        await new Promise((resolve) => setTimeout(resolve, 10));
        running--;
        return 61;
      });
      organizer.renameConfig.matchPattern = "(?<stem>[^.]+)";
      organizer.renameConfig.renamePattern = "$<stem>_$<length>";
      await triggerScan();
      await drainAsync(1000);

      expect(maxRunning).toBeGreaterThan(0);
      expect(maxRunning).toBeLessThanOrEqual(4);
      expect(organizer.durationLoading).toBe(false);
      expect(mockInvoke.mock.calls.filter(([cmd]) => cmd === "get_video_duration")).toHaveLength(30);
    });
  });

  describe("orphan filter", () => {
    it("lists nothing while no partner extension is entered", async () => {
      organizer.filters.orphanCheck = { partnerExtensions: [] };
      mockReadDir.mockResolvedValue([file("a.raf"), file("b.jpg"), file("IMG_O1234.AAE")]);
      await triggerScan();
      expect(organizer.entries).toEqual([]);
    });

    it("lists only files without a partner, including camera _O sidecars", async () => {
      organizer.filters.orphanCheck = { partnerExtensions: ["jpg"] };
      mockReadDir.mockResolvedValue([
        file("photo_of_cat.raf"),
        file("photo_of_cat.jpg"),
        file("lonely.raf"),
        file("IMG_O1234.AAE"),
        file("IMG_1234.JPG"),
        file("IMG_O5678.AAE"),
      ]);
      await triggerScan();
      expect(organizer.entries.map((e) => e.path)).toEqual(["IMG_O5678.AAE", "lonely.raf"]);
    });
  });

  describe("recursive scan", () => {
    it("includes nested entries with relative paths", async () => {
      organizer.scanConfig.recursive = true;
      mockReadDir.mockResolvedValueOnce([folder("sub")]).mockResolvedValueOnce([file("nested.txt")]);
      await triggerScan();
      expect(organizer.entries.map((e) => e.path)).toContain("sub/nested.txt");
    });

    it("does not recurse into excluded directories", async () => {
      organizer.scanConfig.recursive = true;
      organizer.filters.excludePatterns = ["node_modules"];
      mockReadDir
        .mockResolvedValueOnce([folder("node_modules"), file("index.ts")])
        .mockResolvedValueOnce([file("inside.ts")]);
      await triggerScan();
      expect(organizer.entries.map((e) => e.path)).not.toContain("node_modules/inside.ts");
    });
  });

  describe("reload()", () => {
    it("triggers an immediate scan bypassing the debounce", async () => {
      organizer.path = "/test";
      await tick(); // let $effect run
      await vi.advanceTimersByTimeAsync(100); // debounce not yet fired

      mockReadDir.mockResolvedValue([file("a.txt")]);
      organizer.reload();
      await drainAsync(0);

      expect(organizer.entries).toHaveLength(1);
      expect(organizer.entries[0].path).toBe("a.txt");
    });
  });

  describe("deleteAll()", () => {
    beforeEach(async () => {
      mockExists.mockResolvedValue(true);
      mockInvoke.mockResolvedValue(undefined);
      mockReadDir.mockResolvedValue([file("a.txt"), file("b.txt")]);
      await triggerScan();
    });

    it("sets state to deleting during execution, then done", async () => {
      let stateWhileDeleting: string | null = null;
      mockInvoke.mockImplementation(async () => {
        stateWhileDeleting = organizer.state;
      });
      await organizer.deleteAll();
      expect(stateWhileDeleting).toBe("deleting");
      expect(organizer.state).toBe("done");
    });

    it("marks each entry ok after successful removal", async () => {
      await organizer.deleteAll();
      expect(mockInvoke).toHaveBeenCalledTimes(1);
      expect(mockInvoke).toHaveBeenCalledWith("move_to_trash", {
        paths: ["/test/b.txt", "/test/a.txt"],
      });
      expect(organizer.entries.every((e) => e.status?.ok === true)).toBe(true);
    });

    it("skips ignored entries", async () => {
      organizer.entries[0].ignored = true;
      await organizer.deleteAll();
      expect(organizer.entries[0].status).toBeUndefined();
      expect(organizer.entries[1].status?.ok).toBe(true);
    });

    it("never trashes an ignored entry together with its folder", async () => {
      organizer.scanConfig.recursive = true;
      mockReadDir.mockImplementation(async (p) =>
        String(p) === "/test" ? [folder("a")] : [file("keep.jpg"), file("drop.jpg")],
      );
      await triggerScan();
      expect(organizer.entries.map((e) => e.path)).toEqual(["a", "a/drop.jpg", "a/keep.jpg"]);
      organizer.entries[2].ignored = true;

      await organizer.deleteAll();

      expect(mockInvoke).toHaveBeenCalledWith("move_to_trash", { paths: ["/test/a/drop.jpg"] });
      expect(organizer.entries[0].status).toEqual({ ok: false, message: "Contains ignored entries" });
      expect(organizer.entries[1].status).toEqual({ ok: true });
      expect(organizer.entries[2].status).toBeUndefined();
    });

    it("never trashes an entry hidden by an exclude pattern together with its folder", async () => {
      organizer.scanConfig.recursive = true;
      organizer.filters.excludePatterns = ["*.jpg", "keep"];
      mockReadDir.mockImplementation(async (p) => {
        if (String(p) === "/test") return [folder("trip"), folder("other")];
        if (String(p) === "/test/trip") return [file("a.jpg"), file("b.txt")];
        if (String(p) === "/test/other") return [folder("keep"), file("c.txt")];
        return [file("d.txt")];
      });
      await triggerScan();
      expect(organizer.entries.map((e) => e.path)).toEqual(["other", "other/c.txt", "trip", "trip/b.txt"]);

      await organizer.deleteAll();

      expect(mockInvoke).toHaveBeenCalledWith("move_to_trash", { paths: ["/test/trip/b.txt", "/test/other/c.txt"] });
      expect(organizer.entries.map((e) => e.status)).toEqual([
        { ok: false, message: "Contains excluded entries" },
        { ok: true },
        { ok: false, message: "Contains excluded entries" },
        { ok: true },
      ]);
    });

    it("still trashes a folder whose contents only fail to match the include patterns", async () => {
      organizer.scanConfig.recursive = true;
      organizer.filters.includePatterns = ["build"];
      mockReadDir.mockImplementation(async (p) => (String(p) === "/test" ? [folder("build")] : [file("out.js")]));
      await triggerScan();
      expect(organizer.entries.map((e) => e.path)).toEqual(["build"]);

      await organizer.deleteAll();

      expect(mockInvoke).toHaveBeenCalledWith("move_to_trash", { paths: ["/test/build"] });
    });

    it("marks entry Not found when file does not exist", async () => {
      mockExists.mockResolvedValue(false);
      await organizer.deleteAll();
      expect(organizer.entries[0].status).toEqual({ ok: false, message: "Not found" });
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it("marks entry with error message when remove throws", async () => {
      mockInvoke.mockRejectedValue(new Error("permission denied"));
      await organizer.deleteAll();
      expect(mockInvoke).toHaveBeenCalledTimes(1);
      expect(organizer.entries.every((e) => e.status?.ok === false)).toBe(true);
      expect(organizer.entries.every((e) => e.status?.ok === false && e.status.message === "permission denied")).toBe(
        true,
      );
    });

    it("reports per entry what the Trash took when the batch fails part way", async () => {
      const onDisk = new Set(["/test/a.txt", "/test/b.txt"]);
      mockExists.mockImplementation(async (p) => onDisk.has(String(p)));
      mockInvoke.mockImplementation(async (cmd) => {
        if (cmd !== "move_to_trash") return;
        onDisk.delete("/test/b.txt"); // trashed before the error
        throw "a.txt is locked";
      });

      await organizer.deleteAll();

      expect(organizer.entries.find((e) => e.path === "a.txt")!.status).toEqual({
        ok: false,
        message: "a.txt is locked",
      });
      expect(organizer.entries.find((e) => e.path === "b.txt")!.status).toEqual({ ok: true });
    });

    it("does not start a second execution when already executing", async () => {
      let resolveExists!: (v: boolean) => void;
      mockExists.mockReturnValueOnce(
        new Promise((res) => {
          resolveExists = res;
        }),
      );

      const first = organizer.deleteAll();
      await Promise.resolve();
      await Promise.resolve();
      expect(organizer.state).toBe("deleting");

      await organizer.deleteAll(); // returns early
      expect(mockInvoke).not.toHaveBeenCalled();

      resolveExists(false);
      await first;
      expect(organizer.state).toBe("done");
    });

    it("passes a selected parent once for a hierarchy", async () => {
      organizer.scanConfig.recursive = true;
      mockReadDir.mockResolvedValueOnce([folder("sub")]).mockResolvedValueOnce([file("file.txt")]);
      await triggerScan();

      const deletedPaths: string[] = [];
      mockInvoke.mockImplementation(async (_command, args) => {
        deletedPaths.push(...(args as { paths: string[] }).paths);
      });

      await organizer.deleteAll();

      expect(deletedPaths).toEqual(["/test/sub"]);
      expect(mockInvoke).toHaveBeenCalledTimes(1);
      expect(organizer.entries.every((e) => e.status?.ok === true)).toBe(true);
    });

    describe("with isEmpty filter", () => {
      beforeEach(() => {
        organizer.filters.isEmpty = true;
      });

      it("skips a folder that became non-empty since scan", async () => {
        mockReadDir.mockResolvedValue([folder("mydir")]);
        mockIsEntryEmpty.mockResolvedValueOnce(true); // scan: empty → include
        mockIsEntryEmpty.mockResolvedValueOnce(false); // deleteAll: no longer empty
        await triggerScan();

        await organizer.deleteAll();

        expect(mockInvoke).not.toHaveBeenCalled();
        expect(organizer.entries[0].status).toEqual({ ok: false, message: "Not empty" });
      });

      it("deletes a folder that is still empty", async () => {
        mockReadDir.mockResolvedValue([folder("mydir")]);
        mockIsEntryEmpty.mockResolvedValue(true);
        await triggerScan();

        await organizer.deleteAll();

        expect(mockInvoke).toHaveBeenCalledWith("move_to_trash", { paths: ["/test/mydir"] });
        expect(organizer.entries[0].status?.ok).toBe(true);
      });

      it("skips a file that became non-empty since scan", async () => {
        mockReadDir.mockResolvedValue([file("was-empty.txt")]);
        mockIsEntryEmpty.mockResolvedValueOnce(true); // scan: empty → include
        mockIsEntryEmpty.mockResolvedValueOnce(false); // deleteAll: no longer empty
        await triggerScan();

        await organizer.deleteAll();

        expect(mockInvoke).not.toHaveBeenCalled();
        expect(organizer.entries[0].status).toEqual({ ok: false, message: "Not empty" });
      });

      describe("folder that is only empty once its listed contents are deleted", () => {
        beforeEach(async () => {
          organizer.scanConfig.recursive = true;
          mockExists.mockResolvedValue(true);
          mockInvoke.mockResolvedValue(undefined);
          // on disk, dir/ still holds empty.txt (and a system file) until the deletion runs
          mockReadDir.mockImplementation(async (p) =>
            String(p) === "/test" ? [folder("dir")] : [file("empty.txt"), file(".DS_Store")],
          );
          mockIsEntryEmpty.mockImplementation(async (p) => String(p) === "/test/dir/empty.txt");
          await triggerScan();
        });

        it("deletes the folder together with its contents", async () => {
          expect(organizer.entries.map((e) => e.path)).toEqual(["dir", "dir/empty.txt"]);

          await organizer.deleteAll();

          expect(mockInvoke).toHaveBeenCalledWith("move_to_trash", { paths: ["/test/dir"] });
          expect(organizer.entries.map((e) => e.status)).toEqual([{ ok: true }, { ok: true }]);
        });

        it("keeps the folder when one of its contents is ignored", async () => {
          organizer.entries[1].ignored = true;

          await organizer.deleteAll();

          expect(mockInvoke).not.toHaveBeenCalled();
          expect(organizer.entries[0].status).toEqual({ ok: false, message: "Contains ignored entries" });
        });

        it("keeps the folder when a new file appeared in it since the scan", async () => {
          mockReadDir.mockResolvedValue([file("empty.txt"), file("new.txt")]);

          await organizer.deleteAll();

          expect(mockInvoke).toHaveBeenCalledWith("move_to_trash", { paths: ["/test/dir/empty.txt"] });
          expect(organizer.entries[0].status).toEqual({ ok: false, message: "Not empty" });
        });
      });

      it("lists a folder whose only other content is an AppleDouble ._ file", async () => {
        organizer.scanConfig.recursive = true;
        mockReadDir.mockImplementation(async (p) =>
          String(p) === "/test" ? [folder("dir")] : [file("empty.txt"), file("._empty.txt")],
        );
        mockIsEntryEmpty.mockImplementation(async (p) => String(p) === "/test/dir/empty.txt");
        await triggerScan();

        expect(organizer.entries.map((e) => e.path)).toEqual(["dir", "dir/empty.txt"]);
      });

      it("deletes a file that is still empty", async () => {
        mockReadDir.mockResolvedValue([file("empty.txt")]);
        mockIsEntryEmpty.mockResolvedValue(true);
        await triggerScan();

        await organizer.deleteAll();

        expect(mockInvoke).toHaveBeenCalledWith("move_to_trash", { paths: ["/test/empty.txt"] });
        expect(organizer.entries[0].status?.ok).toBe(true);
      });
    });
  });

  describe("renameAll()", () => {
    beforeEach(async () => {
      organizer.renameConfig.matchPattern = "(?<stem>.+)\\.txt";
      organizer.renameConfig.renamePattern = "renamed_$<stem>";
      flushSync();
      vi.mocked(rename).mockResolvedValue(undefined);
      mockReadDir.mockResolvedValue([file("a.txt"), file("b.txt")]);
      await triggerScan();
      // sources exist, targets do not
      mockExists.mockImplementation(async (p) => p === "/test/a.txt" || p === "/test/b.txt");
    });

    it("sets state to renaming during execution, then done", async () => {
      let stateWhileRenaming: string | null = null;
      vi.mocked(rename).mockImplementation(async () => {
        stateWhileRenaming = organizer.state;
      });
      await organizer.renameAll();
      expect(stateWhileRenaming).toBe("renaming");
      expect(organizer.state).toBe("done");
    });

    it("renames matching entries with correct paths", async () => {
      await organizer.renameAll();
      expect(vi.mocked(rename)).toHaveBeenCalledWith("/test/a.txt", "/test/renamed_a.txt");
      expect(vi.mocked(rename)).toHaveBeenCalledWith("/test/b.txt", "/test/renamed_b.txt");
      expect(organizer.entries.every((e) => e.status?.ok === true)).toBe(true);
    });

    it("preserves directory prefix for nested entries", async () => {
      organizer.scanConfig.recursive = true;
      mockReadDir.mockResolvedValueOnce([folder("sub")]).mockResolvedValueOnce([file("c.txt")]);
      await triggerScan();
      mockExists.mockImplementation(async (p) => p === "/test/sub/c.txt");
      await organizer.renameAll();
      expect(vi.mocked(rename)).toHaveBeenCalledWith("/test/sub/c.txt", "/test/sub/renamed_c.txt");
    });

    it("skips ignored entries", async () => {
      organizer.entries[0].ignored = true;
      await organizer.renameAll();
      expect(organizer.entries[0].status).toBeUndefined();
      expect(organizer.entries[1].status?.ok).toBe(true);
    });

    it("skips entries that do not match the regex", async () => {
      mockReadDir.mockResolvedValue([file("a.txt"), file("no-match")]);
      await triggerScan();
      mockExists.mockImplementation(async (p) => p === "/test/a.txt");
      await organizer.renameAll();
      expect(organizer.entries.find((e) => e.path === "no-match")?.status).toBeUndefined();
    });

    it("skips entries where new name equals old name", async () => {
      organizer.renameConfig.matchPattern = ".*";
      organizer.renameConfig.renamePattern = "$<filename>";
      flushSync();
      await organizer.renameAll();
      expect(vi.mocked(rename)).not.toHaveBeenCalled();
    });

    it("marks both entries when two would rename to the same path", async () => {
      // both a.txt and b.txt → same.txt with this pattern
      organizer.renameConfig.matchPattern = "(?<stem>[^.]+)";
      organizer.renameConfig.renamePattern = "same";
      flushSync();
      await organizer.renameAll();
      expect(organizer.entries[0].status).toEqual({ ok: false, message: "Name conflict with another entry" });
      expect(organizer.entries[1].status).toEqual({ ok: false, message: "Name conflict with another entry" });
      expect(vi.mocked(rename)).not.toHaveBeenCalled();
    });

    it("conflict does not block unrelated entries", async () => {
      // a.txt and b.txt conflict (both → same.txt); c.md renames to same.md without conflict
      organizer.renameConfig.matchPattern = "(?<stem>[^.]+)";
      organizer.renameConfig.renamePattern = "same";
      flushSync();
      mockReadDir.mockResolvedValue([file("a.txt"), file("b.txt"), file("c.md")]);
      organizer.reload();
      await drainAsync(0);
      mockExists.mockImplementation(async (p) => ["a.txt", "b.txt", "c.md"].some((f) => String(p).endsWith(`/${f}`)));
      await organizer.renameAll();
      expect(organizer.entries[2].status?.ok).toBe(true);
    });

    it("marks entry Not found when source does not exist", async () => {
      mockExists.mockResolvedValue(false);
      await organizer.renameAll();
      expect(organizer.entries[0].status).toEqual({ ok: false, message: "Not found" });
      expect(vi.mocked(rename)).not.toHaveBeenCalled();
    });

    it("marks entry Already exists when target exists and is not a source path", async () => {
      // both source and non-source target exist
      mockExists.mockResolvedValue(true);
      await organizer.renameAll();
      expect(organizer.entries[0].status).toEqual({ ok: false, message: "Already exists" });
      expect(vi.mocked(rename)).not.toHaveBeenCalled();
    });

    /**
     * In-memory file system where rename overwrites the target, as it does on macOS and Linux.
     * Renaming a folder moves everything below it along.
     */
    function fakeFs(files: Record<string, string>, { caseInsensitive = false } = {}) {
      const fs = new Map(Object.entries(files));
      const key = (p: string) => (caseInsensitive ? p.toLowerCase() : p);
      const find = (p: string) => [...fs.keys()].find((k) => key(k) === key(p));
      mockExists.mockImplementation(async (p) => find(String(p)) !== undefined);
      vi.mocked(rename).mockImplementation(async (from, to) => {
        const src = find(String(from));
        const dst = String(to);
        if (src === undefined) throw new Error(`ENOENT ${String(from)}`);
        for (const [path, content] of [...fs]) {
          if (path === src || key(path).startsWith(`${key(src)}/`)) {
            fs.delete(path);
            const existing = find(dst + path.slice(src.length));
            if (existing !== undefined) fs.delete(existing);
            fs.set(dst + path.slice(src.length), content);
          }
        }
      });
      return fs;
    }

    describe("case-only renames", () => {
      beforeEach(async () => {
        organizer.renameConfig.matchPattern = "^p(?<rest>[^.]*)";
        organizer.renameConfig.renamePattern = "P$<rest>";
        flushSync();
        mockReadDir.mockResolvedValue([file("photo.JPG")]);
        organizer.reload();
        await drainAsync(0);
      });

      it("renames on a case-insensitive file system (macOS, Windows)", async () => {
        const fs = fakeFs({ "/test/photo.JPG": "P" }, { caseInsensitive: true });
        await organizer.renameAll();
        expect(organizer.entries[0].status).toEqual({ ok: true });
        expect(Object.fromEntries(fs)).toEqual({ "/test/Photo.JPG": "P" });
      });

      it("does not overwrite a different file on a case-sensitive file system (Linux)", async () => {
        const fs = fakeFs({ "/test/photo.JPG": "p", "/test/Photo.JPG": "OTHER" });
        await organizer.renameAll();
        expect(organizer.entries[0].status).toEqual({ ok: false, message: "Already exists" });
        expect(Object.fromEntries(fs)).toEqual({ "/test/photo.JPG": "p", "/test/Photo.JPG": "OTHER" });
      });
    });

    it("renames a folder and the entries inside it", async () => {
      organizer.scanConfig.recursive = true;
      organizer.renameConfig.matchPattern = "^(?<stem>[^.]+)";
      organizer.renameConfig.renamePattern = "x_$<stem>";
      flushSync();
      mockReadDir.mockResolvedValueOnce([folder("2024")]).mockResolvedValueOnce([file("a.jpg")]);
      await triggerScan();
      expect(organizer.entries.map((e) => e.path)).toEqual(["2024", "2024/a.jpg"]);
      const fs = fakeFs({ "/test/2024": "DIR", "/test/2024/a.jpg": "A" });

      await organizer.renameAll();

      expect(organizer.entries.map((e) => e.status)).toEqual([{ ok: true }, { ok: true }]);
      expect(Object.fromEntries(fs)).toEqual({ "/test/x_2024": "DIR", "/test/x_2024/x_a.jpg": "A" });
    });

    it("chain rename keeps every file", async () => {
      // a.txt → renamed_a.txt (target is a source); renamed_a.txt → renamed_renamed_a.txt
      mockReadDir.mockResolvedValue([file("a.txt"), file("renamed_a.txt")]);
      organizer.reload();
      await drainAsync(0);
      const fs = fakeFs({ "/test/a.txt": "A", "/test/renamed_a.txt": "RA" });
      await organizer.renameAll();
      expect(organizer.entries.every((e) => e.status?.ok === true)).toBe(true);
      expect(Object.fromEntries(fs)).toEqual({ "/test/renamed_a.txt": "A", "/test/renamed_renamed_a.txt": "RA" });
    });

    it("swaps two names without losing a file", async () => {
      organizer.renameConfig.matchPattern = "(?<a>\\w)-(?<b>\\w)";
      organizer.renameConfig.renamePattern = "$<b>-$<a>";
      flushSync();
      mockReadDir.mockResolvedValue([file("x-y.txt"), file("y-x.txt")]);
      organizer.reload();
      await drainAsync(0);
      const fs = fakeFs({ "/test/x-y.txt": "XY", "/test/y-x.txt": "YX" });
      await organizer.renameAll();
      expect(organizer.entries.every((e) => e.status?.ok === true)).toBe(true);
      expect(Object.fromEntries(fs)).toEqual({ "/test/y-x.txt": "XY", "/test/x-y.txt": "YX" });
    });

    it("moves a parked file back when its final rename fails", async () => {
      mockReadDir.mockResolvedValue([file("a.txt"), file("renamed_a.txt")]);
      organizer.reload();
      await drainAsync(0);
      const fs = fakeFs({ "/test/a.txt": "A", "/test/renamed_a.txt": "RA" });
      const fsRename = vi.mocked(rename).getMockImplementation()!;
      vi.mocked(rename).mockImplementation(async (from, to) => {
        if (String(to) !== "/test/renamed_a.txt" && String(to).startsWith("/test/renamed_")) {
          throw new Error("permission denied");
        }
        if (String(from) === "/test/a.txt") throw new Error("locked");
        return fsRename(from, to);
      });
      await organizer.renameAll();
      const parked = organizer.entries.find((e) => e.path === "renamed_a.txt")!;
      expect(parked.status).toEqual({ ok: false, message: "permission denied" });
      expect(Object.fromEntries(fs)).toEqual({ "/test/a.txt": "A", "/test/renamed_a.txt": "RA" });
    });

    it("leaves a parked file under its temporary name when its original name was taken meanwhile", async () => {
      mockReadDir.mockResolvedValue([file("a.txt"), file("renamed_a.txt")]);
      organizer.reload();
      await drainAsync(0);
      const fs = fakeFs({ "/test/a.txt": "A", "/test/renamed_a.txt": "RA" });
      const fsRename = vi.mocked(rename).getMockImplementation()!;
      vi.mocked(rename).mockImplementation(async (from, to) => {
        if (String(to) === "/test/renamed_renamed_a.txt") throw new Error("permission denied");
        return fsRename(from, to);
      });
      await organizer.renameAll();
      const parked = organizer.entries.find((e) => e.path === "renamed_a.txt")!;
      expect(parked.status?.ok).toBe(false);
      expect(parked.status?.ok === false && parked.status.message).toMatch(
        /^permission denied; left as renamed_a\.txt\.fm-renaming-[0-9a-f]{8}$/,
      );
      expect([...fs.values()].sort()).toEqual(["A", "RA"]);
    });

    it("reports Already exists when the source that would free a target cannot be moved", async () => {
      mockReadDir.mockResolvedValue([file("a.txt"), file("renamed_a.txt")]);
      organizer.reload();
      await drainAsync(0);
      const fs = fakeFs({ "/test/a.txt": "A", "/test/renamed_a.txt": "RA" });
      const fsRename = vi.mocked(rename).getMockImplementation()!;
      vi.mocked(rename).mockImplementation(async (from, to) => {
        if (String(from) === "/test/renamed_a.txt") throw new Error("busy");
        return fsRename(from, to);
      });
      await organizer.renameAll();
      expect(organizer.entries.find((e) => e.path === "a.txt")!.status).toEqual({
        ok: false,
        message: "Already exists",
      });
      expect(Object.fromEntries(fs)).toEqual({ "/test/a.txt": "A", "/test/renamed_a.txt": "RA" });
    });

    it("marks entry with error message when rename throws", async () => {
      vi.mocked(rename).mockRejectedValue(new Error("permission denied"));
      await organizer.renameAll();
      expect(organizer.entries[0].status).toEqual({ ok: false, message: "permission denied" });
    });

    it("does not start a second execution when already executing", async () => {
      let resolveExists!: (v: boolean) => void;
      mockExists.mockReturnValueOnce(
        new Promise((res) => {
          resolveExists = res;
        }),
      );
      const first = organizer.renameAll();
      await Promise.resolve();
      await Promise.resolve();
      expect(organizer.state).toBe("renaming");
      await organizer.renameAll();
      expect(vi.mocked(rename)).not.toHaveBeenCalled();
      resolveExists(false);
      await first;
      expect(organizer.state).toBe("done");
    });
  });

  describe("moveAll()", () => {
    const TARGET = "/target";
    const moveFileCalls = () => mockInvoke.mock.calls.filter(([cmd]) => cmd === "move_file").map(([, args]) => args);

    beforeEach(async () => {
      organizer.moveConfig.targetPath = TARGET;
      await tick();
      await drainAsync();
      mockExists.mockResolvedValue(false);
      mockInvoke.mockResolvedValue(undefined);
      mockReadDir.mockResolvedValue([file("a.txt"), file("b.txt")]);
      await triggerScan();
    });

    it("sets state to moving during execution, then done", async () => {
      let stateWhileMoving: string | null = null;
      mockInvoke.mockImplementation(async (cmd) => {
        if (cmd === "move_file") stateWhileMoving = organizer.state;
      });
      mockExists.mockResolvedValueOnce(true).mockResolvedValue(false); // oldFullPath exists, newFullPath does not
      await organizer.moveAll();
      expect(stateWhileMoving).toBe("moving");
      expect(organizer.state).toBe("done");
    });

    it("moves each entry to targetPath/basename with the backend, which also handles other volumes", async () => {
      mockExists.mockImplementation(async (p) => String(p).startsWith("/test/"));
      await organizer.moveAll();
      expect(moveFileCalls()).toEqual([
        { from: "/test/a.txt", to: `${TARGET}/a.txt` },
        { from: "/test/b.txt", to: `${TARGET}/b.txt` },
      ]);
      expect(vi.mocked(rename)).not.toHaveBeenCalled();
      expect(organizer.entries.every((e) => e.status?.ok === true)).toBe(true);
    });

    it("skips ignored entries", async () => {
      mockExists.mockImplementation(async (p) => String(p).startsWith("/test/"));
      organizer.entries[0].ignored = true;
      await organizer.moveAll();
      expect(organizer.entries[0].status).toBeUndefined();
      expect(organizer.entries[1].status?.ok).toBe(true);
    });

    it("marks entry Not found when source does not exist", async () => {
      mockExists.mockResolvedValue(false);
      await organizer.moveAll();
      expect(organizer.entries[0].status).toEqual({ ok: false, message: "Not found" });
      expect(moveFileCalls()).toEqual([]);
    });

    it("marks entry Already exists when target is occupied at move time", async () => {
      mockExists.mockResolvedValue(true); // both oldFullPath and newFullPath exist
      await organizer.moveAll();
      expect(organizer.entries[0].status).toEqual({ ok: false, message: "Already exists" });
      expect(moveFileCalls()).toEqual([]);
    });

    it("marks both entries when two entries share the same basename", async () => {
      mockReadDir.mockResolvedValue([file("a.txt"), folder("sub")]);
      await triggerScan();
      // inject a second entry whose basename would collide
      organizer.entries[1] = { path: "other/a.txt", isFile: true, ignored: false };
      await organizer.moveAll();
      expect(organizer.entries[0].status).toEqual({ ok: false, message: "Name conflict with another entry" });
      expect(organizer.entries[1].status).toEqual({ ok: false, message: "Name conflict with another entry" });
      expect(moveFileCalls()).toEqual([]);
    });

    it("marks entry with error message when moving fails", async () => {
      mockExists.mockImplementation(async (p) => String(p).startsWith("/test/"));
      mockInvoke.mockRejectedValue("permission denied");
      await organizer.moveAll();
      expect(organizer.entries[0].status).toEqual({ ok: false, message: "permission denied" });
    });

    it("does not start a second execution when already executing", async () => {
      let resolveExists!: (v: boolean) => void;
      mockExists.mockReturnValueOnce(
        new Promise((res) => {
          resolveExists = res;
        }),
      );
      const first = organizer.moveAll();
      await Promise.resolve();
      await Promise.resolve();
      expect(organizer.state).toBe("moving");
      await organizer.moveAll();
      expect(moveFileCalls()).toEqual([]);
      resolveExists(false);
      await first;
      expect(organizer.state).toBe("done");
    });

    it("skips folder entries", async () => {
      mockReadDir.mockResolvedValue([file("a.txt"), folder("sub")]);
      organizer.reload();
      await drainAsync(0);
      mockExists.mockImplementation(async (p) => String(p).startsWith("/test/"));
      await organizer.moveAll();
      expect(moveFileCalls()).toEqual([{ from: "/test/a.txt", to: `${TARGET}/a.txt` }]);
      expect(organizer.entries.find((e) => e.path === "sub")?.status).toBeUndefined();
    });

    it("does nothing when moveTargetIsValid is false", async () => {
      mockStat.mockResolvedValue(REGULAR_FILE);
      organizer.moveConfig.targetPath = "/some/file.txt";
      await tick();
      await drainAsync();
      await organizer.moveAll();
      expect(organizer.state).toBe("idle");
      expect(moveFileCalls()).toEqual([]);
    });
  });

  describe("moveTargetIsValid", () => {
    async function setMoveTarget(path: string) {
      organizer.moveConfig.targetPath = path;
      await tick();
      await drainAsync();
    }

    it("is true when targetPath is empty", async () => {
      await setMoveTarget("");
      expect(organizer.moveTargetIsValid).toBe(true);
    });

    it("is true when targetPath points to a directory", async () => {
      await setMoveTarget("/some/dir");
      expect(organizer.moveTargetIsValid).toBe(true);
    });

    it("is false when targetPath points to a file", async () => {
      mockStat.mockResolvedValue(REGULAR_FILE);
      await setMoveTarget("/some/file.txt");
      expect(organizer.moveTargetIsValid).toBe(false);
      expect(organizer.moveTargetError).toBe("Path is not a directory");
    });

    it("is false and sets error when stat throws", async () => {
      mockStat.mockRejectedValue(new Error("not found"));
      await setMoveTarget("/nonexistent");
      expect(organizer.moveTargetIsValid).toBe(false);
      expect(organizer.moveTargetError).not.toBe("");
    });
  });

  describe("~ for the home folder", () => {
    beforeEach(() => {
      home.dir = "/Users/me";
    });
    afterEach(() => {
      home.dir = null;
    });

    it("scans and executes in the home folder for a path starting with ~/", async () => {
      mockReadDir.mockResolvedValue([file("a.txt")]);
      await triggerScan("~/Movies/");
      expect(organizer.path).toBe("~/Movies/"); // the field keeps what was typed
      expect(organizer.dir).toBe("/Users/me/Movies");
      expect(mockReadDir).toHaveBeenCalledWith("/Users/me/Movies");

      mockExists.mockResolvedValue(true);
      await organizer.deleteAll();
      expect(mockInvoke).toHaveBeenCalledWith("move_to_trash", { paths: ["/Users/me/Movies/a.txt"] });
    });

    it("checks and moves into a move target starting with ~/", async () => {
      mockReadDir.mockResolvedValue([file("a.txt")]);
      await triggerScan("/test");
      organizer.moveConfig.targetPath = "~/sorted";
      await tick();
      await drainAsync();
      expect(mockStat).toHaveBeenCalledWith("/Users/me/sorted");
      expect(organizer.moveTargetIsValid).toBe(true);

      mockExists.mockImplementation(async (p) => String(p).startsWith("/test/"));
      mockInvoke.mockResolvedValue(undefined);
      await organizer.moveAll();
      expect(mockInvoke).toHaveBeenCalledWith("move_file", { from: "/test/a.txt", to: "/Users/me/sorted/a.txt" });
    });
  });

  describe("action", () => {
    it("turns Exclude Folders on when Move is chosen", async () => {
      organizer.filters.excludeFolders = false;
      organizer.action = "move";
      await tick();
      expect(organizer.filters.excludeFolders).toBe(true);
    });
  });

  describe("profiles", () => {
    it("toProfile holds only the chosen sections, never the folder", () => {
      organizer.path = "/test";
      organizer.scanConfig.recursive = true;
      organizer.filters.includePatterns = ["*.mp4"];
      organizer.renameConfig.matchPattern = "(?<n>.*)";
      const profile = organizer.toProfile("p", ["filters", "rename"]);
      expect(profile).toEqual({
        name: "p",
        filters: expect.objectContaining({ recursive: true, includePatterns: ["*.mp4"] }),
        rename: { matchPattern: "(?<n>.*)", renamePattern: "$<filename>" },
      });
      expect(JSON.stringify(profile)).not.toContain("/test");
    });

    it("toProfile returns a copy that later edits do not change", () => {
      organizer.filters.includePatterns = ["*.mp4"];
      const profile = organizer.toProfile("p", ["filters"]);
      organizer.filters.includePatterns = ["*.mkv"];
      expect(profile.filters?.includePatterns).toEqual(["*.mp4"]);
    });

    it("applyProfile sets the sections the profile holds and leaves the rest", () => {
      organizer.path = "/test";
      organizer.moveConfig.targetPath = "/keep";
      organizer.renameConfig.matchPattern = "keep";
      organizer.applyProfile({
        name: "p",
        filters: {
          recursive: true,
          includePatterns: ["*.mp4"],
          excludePatterns: [],
          excludeFiles: true,
          excludeFolders: false,
          excludeSystemFiles: false,
          isEmpty: true,
        },
        action: "rename",
      });
      expect(organizer.path).toBe("/test");
      expect(organizer.scanConfig.recursive).toBe(true);
      expect(organizer.filters.includePatterns).toEqual(["*.mp4"]);
      expect(organizer.filters.excludeFiles).toBe(true);
      expect(organizer.filters.isEmpty).toBe(true);
      expect("recursive" in organizer.filters).toBe(false);
      expect(organizer.action).toBe("rename");
      expect(organizer.moveConfig.targetPath).toBe("/keep");
      expect(organizer.renameConfig.matchPattern).toBe("keep");
    });

    it("applyProfile does not share the profile's objects with the organizer", () => {
      const profile = organizer.toProfile("p", ["filters", "move", "rename"]);
      organizer.applyProfile(profile);
      organizer.filters.includePatterns.push("*.avi");
      organizer.moveConfig.targetPath = "/changed";
      organizer.renameConfig.matchPattern = "changed";
      expect(profile.filters?.includePatterns).toEqual([]);
      expect(profile.move?.targetPath).toBe("");
      expect(profile.rename?.matchPattern).toBe(".*");
    });

    it("applyProfile with Move keeps folders excluded even if the profile's filters list them", async () => {
      organizer.applyProfile({
        name: "p",
        action: "move",
        filters: { ...organizer.toProfile("x", ["filters"]).filters!, excludeFolders: false },
      });
      await tick();
      expect(organizer.filters.excludeFolders).toBe(true);
    });

    it("applyProfile rescans the folder with the new filters", async () => {
      await triggerScan();
      mockReadDir.mockClear();
      organizer.applyProfile({
        name: "p",
        filters: { ...organizer.toProfile("x", ["filters"]).filters!, isEmpty: true },
      });
      await tick();
      await drainAsync();
      expect(mockReadDir).toHaveBeenCalled();
    });

    it("applyProfile does nothing while an operation runs", async () => {
      mockReadDir.mockResolvedValue([file("a.txt")]);
      await triggerScan();
      let finish!: () => void;
      mockExists.mockResolvedValue(true);
      mockInvoke.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
      const deleting = organizer.deleteAll();
      await drainAsync(0);
      expect(organizer.isExecuting).toBe(true);
      organizer.applyProfile({ name: "p", action: "rename" });
      expect(organizer.action).toBe("delete");
      finish();
      await deleting;
    });
  });
});
