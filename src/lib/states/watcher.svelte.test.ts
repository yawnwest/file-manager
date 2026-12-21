// @vitest-environment jsdom
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-fs", () => ({
  stat: vi.fn(),
  readDir: vi.fn(),
  exists: vi.fn(),
  lstat: vi.fn(),
  mkdir: vi.fn(),
  remove: vi.fn(),
  rename: vi.fn(),
  watch: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  Channel: class {
    onmessage: (message: unknown) => void = () => {};
  },
}));

import { exists, lstat, mkdir, readDir, remove, rename, stat, watch } from "@tauri-apps/plugin-fs";
import { invoke } from "@tauri-apps/api/core";
import { home } from "./home.svelte";
import { Watcher } from "./watcher.svelte";
import { VIDEO_EXTENSIONS } from "../constants";

const mockStat = vi.mocked(stat);
const mockReadDir = vi.mocked(readDir);
const mockExists = vi.mocked(exists);
const mockLstat = vi.mocked(lstat);
const mockRename = vi.mocked(rename);
const mockWatch = vi.mocked(watch);
const mockInvoke = vi.mocked(invoke);

type FakeDirEntry = Awaited<ReturnType<typeof readDir>>[number];

function fileEntry(name: string): FakeDirEntry {
  return { name, isFile: true, isDirectory: false, isSymlink: false };
}

/** What process_video returns for a video it processed and whose input it deleted */
const PROCESSED = { warning: null, requeue: false };

const DIRECTORY = { isDirectory: true, isFile: false, size: 0 } as Awaited<ReturnType<typeof stat>>;
const FILE = { isDirectory: false, isFile: true, size: 1024 } as Awaited<ReturnType<typeof stat>>;

describe("Watcher", () => {
  let watcher: Watcher;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    mockStat.mockResolvedValue(DIRECTORY);
    mockExists.mockResolvedValue(true);
    mockReadDir.mockResolvedValue([]);
    mockWatch.mockResolvedValue(vi.fn());
    mockInvoke.mockResolvedValue(undefined);
    watcher = new Watcher({ loadFolder: async () => "", saveFolder: async () => {} });
    await tick();
  });

  afterEach(async () => {
    watcher.cleanup();
    // cleanup cancels the running job asynchronously (it awaits the job id first): let that finish before the
    // mocks are reset, or its invoke would get no promise from the reset mock
    for (let i = 0; i < 10; i++) await tick();
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  // Advances past debounce (300ms) + _waitUntilStable (3 polls × 250ms)
  async function drainAsync(ms = 1500) {
    await vi.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 30; i++) await tick();
  }

  async function setPath(path = "/test") {
    watcher.path = path;
    await watcher.apply();
    await drainAsync();
  }

  describe("~ for the home folder", () => {
    afterEach(() => {
      home.dir = null;
    });

    it("watches and remembers the folder in the home folder for a path starting with ~/", async () => {
      home.dir = "/Users/me";
      const saveFolder = vi.fn(async () => {});
      const w = new Watcher({ loadFolder: async () => "", saveFolder });
      w.path = "~/in/";
      await w.submit();
      await drainAsync();

      expect(w.path).toBe("~/in/"); // the field keeps what was typed
      expect(w.watching).toBe(true);
      expect(mockWatch).toHaveBeenCalledWith("/Users/me/in", expect.any(Function));
      expect(saveFolder).toHaveBeenCalledWith("/Users/me/in");
      w.cleanup();
    });
  });

  describe("submit (Enter and leaving the field)", () => {
    /** Each start (and restart) looks at the folder first */
    function starts() {
      return mockStat.mock.calls.filter(([p]) => p === watcher.dir).length;
    }

    it("starts watching a new path", async () => {
      watcher.path = "/test";
      await watcher.submit();
      await drainAsync();
      expect(watcher.watching).toBe(true);
    });

    it("does not start over for the path it watches already, so Enter and then leaving the field start once", async () => {
      watcher.path = "/test";
      await watcher.submit();
      await drainAsync();
      watcher.log = [{ id: 1, filename: "a.mp4", filePath: "/test/fix/a.mp4", operation: "fix", status: "done" }];

      await watcher.submit();
      await drainAsync();

      expect(starts()).toBe(1);
      expect(watcher.log).toHaveLength(1);
    });

    it("does not start over while it is still starting", async () => {
      watcher.path = "/test";
      void watcher.submit();
      await watcher.submit();
      await drainAsync();
      expect(starts()).toBe(1);
    });

    it("does not start over while it waits for the drive", async () => {
      mockExists.mockResolvedValue(false);
      mockStat.mockRejectedValue(new Error("No such file or directory"));
      watcher.path = "/Volumes/Stick/videos";
      await watcher.submit();
      await drainAsync();
      mockStat.mockClear();

      await watcher.submit();

      expect(mockStat).not.toHaveBeenCalled();
      expect(watcher.waitingForFolder).toBe(true);
    });

    it("tries again after the folder was not found", async () => {
      mockExists.mockResolvedValue(false);
      mockStat.mockRejectedValue(new Error("No such file or directory"));
      watcher.path = "/Users/me/videos";
      await watcher.submit();
      await drainAsync();
      expect(watcher.pathError).toBe("Folder not found");

      // the user creates the folder and presses Enter again
      mockExists.mockResolvedValue(true);
      mockStat.mockResolvedValue(DIRECTORY);
      await watcher.submit();
      await drainAsync();
      expect(watcher.watching).toBe(true);
    });

    it("tries again after ffmpeg was missing", async () => {
      mockInvoke.mockImplementation(async (cmd) => {
        if (cmd === "check_ffmpeg") throw new Error("ffmpeg not found");
      });
      watcher.path = "/test";
      await watcher.submit();
      await drainAsync();
      expect(watcher.ffmpegError).not.toBe("");

      mockInvoke.mockResolvedValue(undefined);
      await watcher.submit();
      await drainAsync();
      expect(watcher.watching).toBe(true);
    });

    it("starts a changed path", async () => {
      watcher.path = "/test";
      await watcher.submit();
      await drainAsync();
      watcher.path = "/other";
      await watcher.submit();
      await drainAsync();
      expect(starts()).toBe(1);
      expect(mockStat).toHaveBeenCalledWith("/test");
    });
  });

  describe("path validation", () => {
    it("sets pathError when stat throws", async () => {
      mockStat.mockRejectedValue(new Error("no such file"));
      await setPath();
      expect(watcher.pathError).toBe("no such file");
    });

    it("sets pathError when path is not a directory", async () => {
      mockStat.mockResolvedValue(FILE);
      await setPath();
      expect(watcher.pathError).toBe("Path is not a directory");
    });

    it("clears pathError on subsequent valid path", async () => {
      mockStat.mockRejectedValueOnce(new Error("fail"));
      await setPath("/bad");
      expect(watcher.pathError).not.toBe("");

      mockStat.mockResolvedValue(DIRECTORY);
      await setPath("/good");
      expect(watcher.pathError).toBe("");
    });

    it("clears pathError when path is emptied", async () => {
      mockStat.mockRejectedValueOnce(new Error("fail"));
      await setPath("/bad");
      await setPath("");
      expect(watcher.pathError).toBe("");
    });

    it("pathIsValid is false when there is a path error", async () => {
      mockStat.mockRejectedValue(new Error("fail"));
      await setPath();
      expect(watcher.pathIsValid).toBe(false);
    });
  });

  describe("ffmpeg check", () => {
    it("sets ffmpegError when check_ffmpeg fails", async () => {
      mockInvoke.mockRejectedValue(new Error("ffmpeg not found"));
      await setPath();
      expect(watcher.ffmpegError).toBe("ffmpeg not found");
    });

    it("does not start watching when ffmpeg is missing", async () => {
      mockInvoke.mockRejectedValue(new Error("ffmpeg not found"));
      await setPath();
      expect(watcher.watching).toBe(false);
    });

    it("starts watching when ffmpeg is available", async () => {
      await setPath();
      expect(watcher.watching).toBe(true);
    });

    it("clears ffmpegError when ffmpeg becomes available", async () => {
      mockInvoke.mockRejectedValueOnce(new Error("not found"));
      await setPath("/a");
      expect(watcher.ffmpegError).not.toBe("");

      mockInvoke.mockResolvedValue(undefined);
      await setPath("/b");
      expect(watcher.ffmpegError).toBe("");
    });

    it("clears ffmpegError when path is cleared", async () => {
      mockInvoke.mockRejectedValue(new Error("not found"));
      await setPath("/a");
      expect(watcher.ffmpegError).not.toBe("");

      await setPath("");
      expect(watcher.ffmpegError).toBe("");
    });
  });

  describe("applying the path", () => {
    it("does not touch a typed path until it is applied", async () => {
      watcher.path = "/Users";
      await tick();
      await drainAsync();

      expect(vi.mocked(mkdir)).not.toHaveBeenCalled();
      expect(mockInvoke).not.toHaveBeenCalledWith("check_ffmpeg");
      expect(watcher.watching).toBe(false);
    });

    it("never clears a tmp folder the app did not create", async () => {
      mockReadDir.mockImplementation(async (p) => (String(p) === "/test/tmp" ? [fileEntry("notes.txt")] : []));
      await setPath("/test");

      expect(watcher.watching).toBe(true);
      expect(vi.mocked(remove)).not.toHaveBeenCalled();
    });

    it("keeps the path as typed, so a bound input does not lose a typed slash", () => {
      watcher.path = "/";
      expect(watcher.path).toBe("/");
      watcher.path = "/Users/";
      expect(watcher.path).toBe("/Users/");
    });

    it("works in the folder without the trailing slash of the typed path", async () => {
      mockReadDir.mockImplementation(async (p) => (String(p) === "/test/fix" ? [fileEntry("clip.mp4")] : []));
      mockStat.mockImplementation(async (p) => (String(p).endsWith(".mp4") ? FILE : DIRECTORY));
      mockInvoke.mockImplementation(async (cmd) => (cmd === "process_video" ? new Promise(() => {}) : undefined));
      await setPath("/test/");

      expect(mockInvoke).toHaveBeenCalledWith(
        "process_video",
        expect.objectContaining({ input: "/test/fix/clip.mp4", tmpDir: "/test/.fm-tmp", outputDir: "/test/output" }),
      );
    });

    it("hands ffmpeg its own working folder", async () => {
      mockReadDir.mockImplementation(async (p) => (String(p) === "/test/fix" ? [fileEntry("clip.mp4")] : []));
      mockStat.mockImplementation(async (p) => (String(p).endsWith(".mp4") ? FILE : DIRECTORY));
      mockInvoke.mockImplementation(async (cmd) => (cmd === "process_video" ? new Promise(() => {}) : undefined));
      await setPath("/test");

      expect(mockInvoke).toHaveBeenCalledWith("process_video", expect.objectContaining({ tmpDir: "/test/.fm-tmp" }));
    });
  });

  describe("waiting for a file to be complete", () => {
    it("waits while a file of final size is still being written (preallocated download)", async () => {
      mockReadDir.mockImplementation(async (p) => (String(p) === "/test/fix" ? [fileEntry("clip.mp4")] : []));
      let writes = 0;
      const start = Date.UTC(2026, 0, 1);
      mockStat.mockImplementation(async (p) => {
        if (!String(p).endsWith(".mp4")) return DIRECTORY;
        // full size from the start; the content keeps being written for the first 12 polls
        const mtime = new Date(start + Math.min(writes++, 12) * 1000);
        return { ...FILE, mtime };
      });
      mockInvoke.mockImplementation(async (cmd) => (cmd === "process_video" ? new Promise(() => {}) : undefined));

      await setPath("/test");
      expect(mockInvoke).not.toHaveBeenCalledWith("process_video", expect.anything());

      await drainAsync(3000);
      expect(mockInvoke).toHaveBeenCalledWith(
        "process_video",
        expect.objectContaining({ input: "/test/fix/clip.mp4" }),
      );
    });
  });

  describe("state reset on path change", () => {
    it("clears log when path changes", async () => {
      await setPath("/a");
      watcher.log.push({
        id: 0,
        filename: "old.mp4",
        filePath: "/a/rotate_left/old.mp4",
        operation: "rotate_left",
        status: "done",
      });
      await setPath("/b");
      expect(watcher.log).toEqual([]);
    });

    it("stops watching when path is cleared", async () => {
      await setPath("/test");
      expect(watcher.watching).toBe(true);

      await setPath("");
      expect(watcher.watching).toBe(false);
    });
  });

  describe("initial scan", () => {
    it("enqueues video files found in subfolders", async () => {
      mockStat.mockImplementation((path: string | URL) =>
        Promise.resolve(path.toString().endsWith(".mp4") ? FILE : DIRECTORY),
      );
      mockReadDir.mockImplementation((path: string | URL) =>
        Promise.resolve(path.toString().includes("/rotate_left") ? [fileEntry("clip.mp4")] : []),
      );
      await setPath("/test");
      expect(watcher.log.length).toBe(1);
      expect(watcher.log[0].filename).toBe("clip.mp4");
      expect(watcher.log[0].operation).toBe("rotate_left");
    });

    it("ignores files with non-video extensions", async () => {
      mockReadDir.mockImplementation((path: string | URL) =>
        Promise.resolve(path.toString().includes("/fix") ? [fileEntry("document.pdf")] : []),
      );
      await setPath("/test");
      expect(watcher.log.length).toBe(0);
    });

    it("accepts every video type the organizer knows", async () => {
      const names = VIDEO_EXTENSIONS.map((ext) => `clip.${ext}`);
      mockReadDir.mockImplementation(async (p) => (String(p) === "/test/fix" ? names.map(fileEntry) : []));
      mockStat.mockImplementation(async (p) => (String(p).includes("/clip.") ? FILE : DIRECTORY));
      await setPath("/test");
      expect(watcher.log.map((e) => e.filename).sort()).toEqual([...names].sort());
    });

    it("ignores system files", async () => {
      mockReadDir.mockImplementation((path: string | URL) =>
        Promise.resolve(path.toString().includes("/fix") ? [fileEntry(".DS_Store")] : []),
      );
      await setPath("/test");
      expect(watcher.log.length).toBe(0);
    });

    it("does not enqueue a file that disappears during stability polling", async () => {
      mockReadDir.mockImplementation((path: string | URL) =>
        Promise.resolve(path.toString().includes("/rotate_left") ? [fileEntry("clip.mp4")] : []),
      );
      let mp4StatCount = 0;
      mockStat.mockImplementation((path: string | URL) => {
        if (path.toString().includes("clip.mp4")) {
          mp4StatCount++;
          if (mp4StatCount === 1) return Promise.resolve(FILE); // initial check in _onFileCreated
          return Promise.reject(new Error("file gone")); // during _waitUntilStable
        }
        return Promise.resolve(DIRECTORY);
      });
      await setPath("/test");
      expect(watcher.log.length).toBe(0);
    });
  });

  describe("watch events", () => {
    type WatchCallback = Parameters<typeof watch>[1];
    // Works whether the watcher calls watch() once with all paths or once per path
    let watchers: { paths: string[]; cb: WatchCallback; stopped: boolean }[];

    beforeEach(() => {
      watchers = [];
      mockWatch.mockImplementation(async (paths, cb) => {
        const w = { paths: [paths].flat().map(String), cb, stopped: false };
        watchers.push(w);
        return () => {
          w.stopped = true;
        };
      });
      mockStat.mockImplementation((path: string | URL) =>
        Promise.resolve(path.toString().endsWith(".mp4") ? FILE : DIRECTORY),
      );
      mockInvoke.mockImplementation((cmd: unknown) =>
        cmd === "process_video" ? new Promise(() => {}) : Promise.resolve(undefined),
      );
    });

    /** Delivers an event for `filePath` to the watcher(s) registered for `watchedPath`. */
    async function emit(watchedPath: string, filePath: string, type: unknown = "any") {
      const targets = watchers.filter((w) => !w.stopped && w.paths.includes(watchedPath));
      expect(targets, `no watcher for ${watchedPath}`).not.toHaveLength(0);
      for (const { cb } of targets) cb({ type, paths: [filePath], attrs: {} } as never);
      await drainAsync();
    }

    it("watches the base folder and each operation folder separately", async () => {
      await setPath("/videos");
      expect(watchers.flatMap((w) => w.paths).sort()).toEqual([
        "/videos",
        "/videos/fix",
        "/videos/rotate_left",
        "/videos/rotate_right",
      ]);
    });

    it("ignores the AppleDouble files macOS writes next to videos on FAT and exFAT drives", async () => {
      mockReadDir.mockImplementation(async (p) => (String(p) === "/videos/fix" ? [fileEntry("._a.mp4")] : []));
      await setPath("/videos");
      await emit("/videos/fix", "/videos/fix/._b.mp4");
      expect(watcher.log).toEqual([]);
      expect(mockInvoke).not.toHaveBeenCalledWith("process_video", expect.anything());
    });

    it("takes the operation from the watched folder, even for canonical event paths", async () => {
      await setPath("/videos");
      await emit("/videos/rotate_right", "/private/videos/rotate_right/clip.mp4");
      expect(watcher.log).toHaveLength(1);
      expect(watcher.log[0]).toMatchObject({ operation: "rotate_right", filename: "clip.mp4" });
    });

    it("ignores videos placed directly in a base folder that is itself named like an operation", async () => {
      await setPath("/videos/fix");
      await emit("/videos/fix", "/videos/fix/clip.mp4");
      expect(watcher.log).toEqual([]);
      expect(mockInvoke).not.toHaveBeenCalledWith("process_video", expect.anything());

      await emit("/videos/fix/fix", "/videos/fix/fix/clip.mp4");
      expect(watcher.log).toHaveLength(1);
      expect(watcher.log[0].operation).toBe("fix");
    });

    it("queues a file only once when the startup scan and an event name it differently", async () => {
      mockReadDir.mockImplementation(async (p) => (String(p) === "/videos/fix" ? [fileEntry("clip.mp4")] : []));
      await setPath("/videos"); // the startup scan queues /videos/fix/clip.mp4
      expect(watcher.log).toHaveLength(1);

      // a late write event for the same file, reported with its canonical path
      await emit("/videos/fix", "/private/videos/fix/clip.mp4");

      expect(watcher.log).toHaveLength(1);
      expect(mockInvoke.mock.calls.filter(([cmd]) => cmd === "process_video")).toHaveLength(1);
    });

    it("keeps a file of the new folder guarded when a job of the previous folder ends", async () => {
      mockReadDir.mockImplementation(async (p) => (String(p).endsWith("/fix") ? [fileEntry("clip.mp4")] : []));
      let rejectFirst!: (e: string) => void;
      let runs = 0;
      mockInvoke.mockImplementation((cmd: unknown) => {
        if (cmd !== "process_video") return Promise.resolve(undefined);
        return ++runs === 1 ? new Promise((_, rej) => (rejectFirst = rej)) : new Promise(() => {});
      });
      await setPath("/a"); // /a/fix/clip.mp4 is processed
      await setPath("/b"); // /b/fix/clip.mp4 waits until the cancelled job has ended
      rejectFirst("Cancelled");
      await drainAsync();
      expect(runs).toBe(2);

      // a late write event for the file that is now being processed
      await emit("/b/fix", "/private/b/fix/clip.mp4");

      expect(watcher.log.map((e) => [e.filePath, e.status])).toEqual([["/b/fix/clip.mp4", "processing"]]);
      expect(runs).toBe(2);
    });

    it("recreates working folders when one is removed from the base folder", async () => {
      await setPath("/videos");
      mockExists.mockImplementation(async (p) => String(p) === "/videos");
      await emit("/videos", "/private/videos/output");
      expect(vi.mocked(mkdir)).toHaveBeenCalledWith("/videos/output");
    });

    it("never creates the watched folder itself, e.g. where a drive was ejected", async () => {
      await setPath("/videos");
      vi.mocked(mkdir).mockClear();
      mockExists.mockResolvedValue(false);
      await emit("/videos", "/private/videos/output");
      expect(vi.mocked(mkdir)).not.toHaveBeenCalled();
    });
    describe("operation folder replaced (a watch on a deleted folder sees nothing on Linux and Windows)", () => {
      const fixWatchers = () => watchers.filter((w) => w.paths.includes("/videos/fix"));

      it("watches a recreated operation folder again", async () => {
        await setPath("/videos");
        mockExists.mockImplementation(async (p) => String(p) !== "/videos/fix");
        await emit("/videos", "/private/videos/fix"); // fix/ was deleted

        expect(vi.mocked(mkdir)).toHaveBeenCalledWith("/videos/fix");
        expect(fixWatchers().map((w) => w.stopped)).toEqual([true, false]);
        mockExists.mockResolvedValue(true);
        await emit("/videos/fix", "/private/videos/fix/clip.mp4");
        expect(watcher.log).toHaveLength(1);
      });

      it("watches and scans an operation folder that was moved in with videos already inside", async () => {
        await setPath("/videos");
        mockReadDir.mockImplementation(async (p) => (String(p) === "/videos/fix" ? [fileEntry("clip.mp4")] : []));
        await emit("/videos", "/private/videos/fix");

        expect(fixWatchers().map((w) => w.stopped)).toEqual([true, false]);
        expect(watcher.log.map((e) => e.filePath)).toEqual(["/videos/fix/clip.mp4"]);
      });

      it("does not watch again or rescan when only the folder's contents or metadata changed", async () => {
        await setPath("/videos");
        mockReadDir.mockImplementation(async (p) => (String(p) === "/videos/fix" ? [fileEntry("failed.mp4")] : []));
        await emit("/videos", "/private/videos/fix", { modify: { kind: "metadata", mode: "write-time" } });
        await emit("/videos", "/private/videos/fix", { modify: { kind: "data", mode: "any" } });
        await emit("/videos", "/private/videos/fix", { access: { kind: "any" } });

        expect(fixWatchers()).toHaveLength(1);
        expect(watcher.log).toEqual([]);
      });

      it("leaves the watchers alone for events about other entries", async () => {
        await setPath("/videos");
        await emit("/videos", "/private/videos/notes.txt");
        expect(watchers).toHaveLength(4);
        expect(watchers.every((w) => !w.stopped)).toBe(true);
      });
    });
  });

  describe("clearFinished", () => {
    function pushEntry(id: number, status: "queued" | "processing" | "done" | "error") {
      watcher.log.push({
        id,
        filename: "test.mp4",
        filePath: "/test/rotate_left/test.mp4",
        operation: "rotate_left",
        status,
      });
    }

    it("removes done entries", () => {
      pushEntry(1, "done");
      watcher.clearFinished();
      expect(watcher.log).toEqual([]);
    });

    it("removes error entries", () => {
      pushEntry(1, "error");
      watcher.clearFinished();
      expect(watcher.log).toEqual([]);
    });

    it("keeps queued entries", () => {
      pushEntry(1, "queued");
      watcher.clearFinished();
      expect(watcher.log.length).toBe(1);
    });

    it("keeps processing entries", () => {
      pushEntry(1, "processing");
      watcher.clearFinished();
      expect(watcher.log.length).toBe(1);
    });

    it("removes only finished entries when mixed", () => {
      pushEntry(1, "queued");
      pushEntry(2, "done");
      pushEntry(3, "processing");
      pushEntry(4, "error");
      watcher.clearFinished();
      const statuses = watcher.log.map((e) => e.status);
      expect(statuses).toContain("queued");
      expect(statuses).toContain("processing");
      expect(statuses).not.toContain("done");
      expect(statuses).not.toContain("error");
    });
  });

  describe("retry", () => {
    function errorEntry() {
      watcher.log.push({
        id: 1,
        filename: "test.mp4",
        filePath: "/test/rotate_left/test.mp4",
        operation: "rotate_left",
        status: "error",
        message: "some error",
      });
      return watcher.log[watcher.log.length - 1];
    }

    it("processes entry when the file still exists", async () => {
      mockStat.mockResolvedValue(FILE);
      mockInvoke.mockImplementation(async (cmd) => (cmd === "process_video" ? PROCESSED : undefined));
      const entry = errorEntry();
      await watcher.retry(entry);
      for (let i = 0; i < 20; i++) await tick();
      expect(entry.status).toBe("done");
    });

    it("sets error message when file no longer exists", async () => {
      mockStat.mockRejectedValue(new Error("not found"));
      const entry = errorEntry();
      await watcher.retry(entry);
      expect(entry.message).toBe("File no longer exists");
      expect(entry.status).toBe("error");
    });

    it("sets error message when path is not a file", async () => {
      mockStat.mockResolvedValue(DIRECTORY);
      const entry = errorEntry();
      await watcher.retry(entry);
      expect(entry.message).toBe("File no longer exists");
    });

    it("does nothing when entry is not in error state", async () => {
      const entry = errorEntry();
      entry.status = "done" as never;
      const callsBefore = mockStat.mock.calls.length;
      await watcher.retry(entry);
      expect(mockStat.mock.calls.length).toBe(callsBefore);
    });
  });

  describe("cancelCurrent", () => {
    function setupProcessing() {
      mockReadDir.mockImplementation((path: string | URL) =>
        Promise.resolve(path.toString().includes("/rotate_left") ? [fileEntry("clip.mp4")] : []),
      );
      mockStat.mockImplementation((path: string | URL) =>
        Promise.resolve(path.toString().endsWith(".mp4") ? FILE : DIRECTORY),
      );
    }

    it("cancels the running job by its id and shows the backend's Cancelled error", async () => {
      setupProcessing();
      let rejectPV!: (e: string) => void;
      mockInvoke.mockImplementation((cmd: unknown) => {
        if (cmd === "process_video")
          return new Promise<null>((_, rej) => {
            rejectPV = rej;
          });
        return Promise.resolve(undefined);
      });

      await setPath("/test");

      const entry = watcher.log[0];
      expect(entry.status).toBe("processing");
      const pvCall = mockInvoke.mock.calls.find(([cmd]) => cmd === "process_video")!;
      const { jobId } = pvCall[1] as { jobId: number };

      await watcher.cancelCurrent();
      expect(mockInvoke).toHaveBeenCalledWith("cancel_video", { jobId });
      rejectPV("Cancelled");
      for (let i = 0; i < 20; i++) await tick();

      expect(entry.status).toBe("error");
      expect(entry.message).toBe("Cancelled");
    });

    it("takes each job id from the backend, so ids stay unique across reloads of the window", async () => {
      setupProcessing();
      let nextId = 100;
      mockInvoke.mockImplementation((cmd: unknown) => {
        if (cmd === "new_video_job") return Promise.resolve(nextId++);
        return cmd === "process_video" ? Promise.reject("boom") : Promise.resolve(undefined);
      });
      await setPath("/test");
      const entry = watcher.log[0];
      expect(entry.status).toBe("error");
      await watcher.retry(entry);
      for (let i = 0; i < 20; i++) await tick();

      const jobIds = mockInvoke.mock.calls
        .filter(([cmd]) => cmd === "process_video")
        .map(([, args]) => (args as { jobId: number }).jobId);
      expect(jobIds).toEqual([100, 101]);
    });

    it("does not lose a cancel that comes while the job id is still being requested", async () => {
      setupProcessing();
      let resolveId!: (id: number) => void;
      mockInvoke.mockImplementation((cmd: unknown) => {
        if (cmd === "new_video_job") return new Promise<number>((res) => (resolveId = res));
        return cmd === "process_video" ? new Promise(() => {}) : Promise.resolve(undefined);
      });
      await setPath("/test");
      expect(watcher.log[0].status).toBe("processing");

      const cancelled = watcher.cancelCurrent();
      resolveId(7);
      await cancelled;

      expect(mockInvoke).toHaveBeenCalledWith("cancel_video", { jobId: 7 });
    });

    it("queues a file again that was replaced while processing (the backend kept it)", async () => {
      setupProcessing();
      let runs = 0;
      mockInvoke.mockImplementation((cmd: unknown) => {
        if (cmd !== "process_video") return Promise.resolve(undefined);
        runs++;
        return Promise.resolve(
          runs === 1 ? { warning: "Input changed during processing, not deleted", requeue: true } : PROCESSED,
        );
      });
      await setPath("/test");
      await drainAsync();

      expect(runs).toBe(2);
      expect(watcher.log.map((e) => [e.filename, e.status])).toEqual([
        ["clip.mp4", "done"],
        ["clip.mp4", "done"],
      ]);
      expect(watcher.log[1].message).toBe("Input changed during processing, not deleted");
    });

    it("does nothing when nothing is processing", async () => {
      await setPath("/test");
      const callsBefore = mockInvoke.mock.calls.length;
      await watcher.cancelCurrent();
      expect(mockInvoke.mock.calls.length).toBe(callsBefore);
    });
  });

  describe("openFolder", () => {
    it("opens the watched folder in the file browser", async () => {
      await setPath("/test/");
      await watcher.openFolder();
      expect(mockInvoke).toHaveBeenCalledWith("open_folder", { path: "/test" });
    });

    it("opens a working folder in the file browser", async () => {
      await setPath();
      await watcher.openFolder("output");
      expect(mockInvoke).toHaveBeenCalledWith("open_folder", { path: "/test/output" });
    });

    it("opens the applied folder, not the text being typed", async () => {
      await setPath();
      watcher.path = "/other";
      await watcher.openFolder();
      expect(mockInvoke).toHaveBeenCalledWith("open_folder", { path: "/test" });
    });

    it("does nothing while not watching", async () => {
      await watcher.openFolder();
      expect(mockInvoke).not.toHaveBeenCalledWith("open_folder", expect.anything());
    });
  });

  describe("moves interrupted by a crash", () => {
    it("finishes a moved video that did not get its name yet, so it is processed", async () => {
      mockReadDir.mockImplementation(async (p) => (String(p) === "/test/fix" ? [fileEntry(".clip.mp4.fm-part")] : []));
      // folders exist, files do not
      mockExists.mockImplementation(async (p) => !String(p).includes("."));
      mockLstat.mockRejectedValue(new Error("not found"));
      await setPath();

      expect(mockRename).toHaveBeenCalledWith("/test/fix/.clip.mp4.fm-part", "/test/fix/clip.mp4");
      expect(vi.mocked(remove)).not.toHaveBeenCalled();
    });

    it("never replaces a file of the same name", async () => {
      mockReadDir.mockImplementation(async (p) => (String(p) === "/test/fix" ? [fileEntry(".clip.mp4.fm-part")] : []));
      mockLstat.mockResolvedValue(FILE as never);
      mockExists.mockResolvedValue(true);
      await setPath();

      expect(mockRename).not.toHaveBeenCalled();
      expect(vi.mocked(remove)).not.toHaveBeenCalled();
    });

    it("removes a cut-off copy (the original is still where it was)", async () => {
      mockReadDir.mockImplementation(async (p) =>
        String(p) === "/test/rotate_left" ? [fileEntry("..clip.mp4.fm-part.fm-copy")] : [],
      );
      await setPath();

      expect(vi.mocked(remove)).toHaveBeenCalledWith("/test/rotate_left/..clip.mp4.fm-part.fm-copy");
      expect(watcher.watching).toBe(true);
    });

    it("leaves the files of a move that is still running alone", async () => {
      await setPath();
      mockLstat.mockRejectedValue(new Error("not found"));
      mockExists.mockImplementation(async (p) => !String(p).includes("."));
      mockStat.mockResolvedValue(FILE);
      let finishCopy!: () => void;
      mockInvoke.mockImplementation((cmd: unknown) =>
        cmd === "move_or_copy_file"
          ? new Promise<void>((resolve) => (finishCopy = resolve))
          : Promise.resolve(undefined),
      );
      const moving = watcher.moveIntoFolder(["/drop/a.mp4"], "fix");
      await drainAsync();
      // the watcher starts over meanwhile (e.g. the folder was applied again)
      mockStat.mockResolvedValue(DIRECTORY);
      mockReadDir.mockImplementation(async (p) =>
        String(p) === "/test/fix" ? [fileEntry(".a.mp4.fm-part"), fileEntry("..a.mp4.fm-part.fm-copy")] : [],
      );
      await setPath();

      expect(mockRename).not.toHaveBeenCalled();
      expect(vi.mocked(remove)).not.toHaveBeenCalled();
      finishCopy();
      await moving;
    });
  });

  describe("moveIntoFolder", () => {
    /** Files at these paths exist; everything else is missing */
    function existing(...paths: string[]) {
      mockExists.mockImplementation(async (p) => paths.includes(String(p)) || !String(p).includes("."));
      mockLstat.mockRejectedValue(new Error("not found"));
    }

    function moveCalls() {
      return mockInvoke.mock.calls.filter(([cmd]) => cmd === "move_or_copy_file" || cmd === "move_file");
    }

    it("moves dropped videos into the operation folder through a hidden partial file", async () => {
      await setPath();
      existing();
      mockStat.mockResolvedValue(FILE);
      const failed = await watcher.moveIntoFolder(["/drop/a.mp4", "/drop/b.MOV"], "rotate_left");
      expect(failed).toEqual([]);
      expect(moveCalls()).toEqual([
        ["move_or_copy_file", { from: "/drop/a.mp4", to: "/test/rotate_left/.a.mp4.fm-part" }],
        ["move_or_copy_file", { from: "/drop/b.MOV", to: "/test/rotate_left/.b.MOV.fm-part" }],
      ]);
      expect(mockRename.mock.calls).toEqual([
        ["/test/rotate_left/.a.mp4.fm-part", "/test/rotate_left/a.mp4"],
        ["/test/rotate_left/.b.MOV.fm-part", "/test/rotate_left/b.MOV"],
      ]);
    });

    it("does not process a dropped video before it is moved completely", async () => {
      await setPath();
      existing();
      mockStat.mockResolvedValue(FILE);
      let finishCopy!: () => void;
      mockInvoke.mockImplementation((cmd: unknown) =>
        cmd === "move_or_copy_file"
          ? new Promise<void>((resolve) => (finishCopy = resolve))
          : Promise.resolve(undefined),
      );
      const moving = watcher.moveIntoFolder(["/drop/a.mp4"], "fix");
      await drainAsync();
      // the watcher sees the partial file while it is copied
      for (const call of mockWatch.mock.calls.filter(([p]) => p === "/test/fix")) {
        call[1]({ type: "any", paths: ["/test/fix/.a.mp4.fm-part"], attrs: {} } as never);
      }
      await drainAsync();
      // listed as moving only: not queued for ffmpeg
      expect(watcher.log.map((e) => e.status)).toEqual(["moving"]);
      expect(mockInvoke).not.toHaveBeenCalledWith("process_video", expect.anything());
      finishCopy();
      await moving;
      expect(mockRename).toHaveBeenCalledWith("/test/fix/.a.mp4.fm-part", "/test/fix/a.mp4");
    });

    it("refuses a file that is still being moved", async () => {
      await setPath();
      existing();
      mockStat.mockResolvedValue(FILE);
      let finishCopy!: () => void;
      mockInvoke.mockImplementation((cmd: unknown) =>
        cmd === "move_or_copy_file"
          ? new Promise<void>((resolve) => (finishCopy = resolve))
          : Promise.resolve(undefined),
      );
      const first = watcher.moveIntoFolder(["/drop/a.mp4"], "fix");
      await drainAsync();
      const second = await watcher.moveIntoFolder(["/drop/a.mp4"], "rotate_left");
      expect(second).toEqual([{ path: "/drop/a.mp4", message: "Is already being moved" }]);
      expect(moveCalls()).toHaveLength(1);
      finishCopy();
      expect(await first).toEqual([]);
    });

    it("puts the file back when one of the same name turned up while it was copied", async () => {
      await setPath();
      let copied = false;
      mockExists.mockImplementation(
        async (p) => (copied && String(p) === "/test/fix/a.mp4") || !String(p).includes("."),
      );
      mockLstat.mockRejectedValue(new Error("not found"));
      mockStat.mockResolvedValue(FILE);
      mockInvoke.mockImplementation(async (cmd: unknown) => {
        if (cmd !== "move_or_copy_file") return undefined;
        copied = true;
        return "moved";
      });
      const failed = await watcher.moveIntoFolder(["/drop/a.mp4"], "fix");
      expect(failed).toEqual([{ path: "/drop/a.mp4", message: "Already exists in fix/" }]);
      expect(moveCalls()).toEqual([
        ["move_or_copy_file", { from: "/drop/a.mp4", to: "/test/fix/.a.mp4.fm-part" }],
        ["move_file", { from: "/test/fix/.a.mp4.fm-part", to: "/drop/a.mp4" }],
      ]);
      expect(mockRename).not.toHaveBeenCalled();
    });

    it("drops its copy when a file of the same name turned up while copying from another drive", async () => {
      await setPath();
      let copied = false;
      mockExists.mockImplementation(
        async (p) => (copied && String(p) === "/test/fix/a.mp4") || !String(p).includes("."),
      );
      mockLstat.mockRejectedValue(new Error("not found"));
      mockStat.mockResolvedValue(FILE);
      mockInvoke.mockImplementation(async (cmd: unknown) => {
        if (cmd !== "move_or_copy_file") return undefined;
        copied = true;
        return "copied";
      });
      const failed = await watcher.moveIntoFolder(["/drop/a.mp4"], "fix");
      expect(failed).toEqual([{ path: "/drop/a.mp4", message: "Already exists in fix/" }]);
      // the original is still on the other drive: only the copy goes
      expect(moveCalls()).toEqual([["move_or_copy_file", { from: "/drop/a.mp4", to: "/test/fix/.a.mp4.fm-part" }]]);
      expect(vi.mocked(remove)).toHaveBeenCalledWith("/test/fix/.a.mp4.fm-part");
      expect(mockRename).not.toHaveBeenCalled();
    });

    it("gives a copy from another drive its name like a moved file", async () => {
      await setPath();
      existing();
      mockStat.mockResolvedValue(FILE);
      mockInvoke.mockImplementation(async (cmd: unknown) => (cmd === "move_or_copy_file" ? "copied" : undefined));
      expect(await watcher.moveIntoFolder(["/Volumes/Other/a.mp4"], "fix")).toEqual([]);
      expect(mockRename).toHaveBeenCalledWith("/test/fix/.a.mp4.fm-part", "/test/fix/a.mp4");
      expect(vi.mocked(remove)).not.toHaveBeenCalled();
    });

    it("shows a dropped video as moving until it is in the operation folder", async () => {
      await setPath();
      existing();
      mockStat.mockResolvedValue(FILE);
      let finishMove!: () => void;
      mockInvoke.mockImplementation((cmd: unknown) =>
        cmd === "move_or_copy_file"
          ? new Promise<void>((resolve) => (finishMove = resolve))
          : Promise.resolve(undefined),
      );
      const moving = watcher.moveIntoFolder(["/drop/a.mp4"], "fix");
      await drainAsync();
      expect(watcher.log).toMatchObject([
        { filename: "a.mp4", filePath: "/drop/a.mp4", operation: "fix", status: "moving" },
      ]);

      finishMove();
      await moving;
      // from here on the watcher lists the file itself, once it sees it in the folder
      expect(watcher.log).toEqual([]);
    });

    it("takes the moving entry away when the move fails", async () => {
      await setPath();
      existing();
      mockStat.mockResolvedValue(FILE);
      mockInvoke.mockImplementation(async (cmd: unknown) => {
        if (cmd === "move_or_copy_file") throw "disk full";
      });
      await watcher.moveIntoFolder(["/drop/a.mp4"], "fix");
      expect(watcher.log).toEqual([]);
    });

    it("keeps moving entries when finished ones are cleared", async () => {
      await setPath();
      existing();
      mockStat.mockResolvedValue(FILE);
      mockInvoke.mockImplementation((cmd: unknown) =>
        cmd === "move_or_copy_file" ? new Promise<void>(() => {}) : Promise.resolve(undefined),
      );
      void watcher.moveIntoFolder(["/drop/a.mp4"], "fix");
      await drainAsync();
      watcher.clearFinished();
      expect(watcher.log.map((e) => e.status)).toEqual(["moving"]);
    });

    it("takes the file name from a Windows path", async () => {
      await setPath("C:/videos");
      existing();
      mockStat.mockResolvedValue(FILE);
      await watcher.moveIntoFolder(["D:\\drop\\clip.mp4"], "fix");
      expect(moveCalls()).toEqual([
        ["move_or_copy_file", { from: "D:\\drop\\clip.mp4", to: "C:/videos/fix/.clip.mp4.fm-part" }],
      ]);
      expect(mockRename).toHaveBeenCalledWith("C:/videos/fix/.clip.mp4.fm-part", "C:/videos/fix/clip.mp4");
    });

    it("skips files that are no videos", async () => {
      await setPath();
      existing();
      mockStat.mockResolvedValue(FILE);
      const failed = await watcher.moveIntoFolder(["/drop/notes.txt"], "fix");
      expect(failed).toEqual([{ path: "/drop/notes.txt", message: "Not a video" }]);
      expect(moveCalls()).toEqual([]);
    });

    it("skips folders", async () => {
      await setPath();
      existing();
      mockStat.mockResolvedValue(DIRECTORY);
      const failed = await watcher.moveIntoFolder(["/drop/folder.mp4"], "fix");
      expect(failed).toEqual([{ path: "/drop/folder.mp4", message: "Not a file" }]);
      expect(moveCalls()).toEqual([]);
    });

    it("never overwrites a file in the operation folder", async () => {
      await setPath();
      existing("/test/fix/a.mp4");
      mockStat.mockResolvedValue(FILE);
      const failed = await watcher.moveIntoFolder(["/drop/a.mp4"], "fix");
      expect(failed).toEqual([{ path: "/drop/a.mp4", message: "Already exists in fix/" }]);
      expect(moveCalls()).toEqual([]);
    });

    it("reports a failed move and goes on with the next file", async () => {
      await setPath();
      existing();
      mockStat.mockResolvedValue(FILE);
      mockInvoke.mockImplementation(async (cmd, args) => {
        if (cmd === "move_or_copy_file" && (args as { from: string }).from === "/drop/a.mp4") throw "disk full";
      });
      const failed = await watcher.moveIntoFolder(["/drop/a.mp4", "/drop/b.mp4"], "fix");
      expect(failed).toEqual([{ path: "/drop/a.mp4", message: "disk full" }]);
      expect(moveCalls()).toHaveLength(2);
    });

    it("reports a dropped file that is gone by now", async () => {
      await setPath();
      existing();
      mockStat.mockRejectedValue(new Error("No such file or directory"));
      const failed = await watcher.moveIntoFolder(["/drop/a.mp4"], "fix");
      expect(failed).toEqual([{ path: "/drop/a.mp4", message: "No such file or directory" }]);
      expect(moveCalls()).toEqual([]);
    });

    it("does nothing while not watching", async () => {
      const failed = await watcher.moveIntoFolder(["/drop/a.mp4"], "fix");
      expect(failed).toEqual([]);
      expect(moveCalls()).toEqual([]);
    });
  });

  describe("saved folder", () => {
    function fakeStore(saved = "") {
      return { loadFolder: vi.fn(async () => saved), saveFolder: vi.fn(async () => {}) };
    }

    it("starts watching the saved folder on restore", async () => {
      const store = fakeStore("/saved");
      const restored = new Watcher(store);
      await restored.restore();
      await drainAsync();
      expect(restored.path).toBe("/saved");
      expect(restored.watching).toBe(true);
      restored.cleanup();
    });

    it("does not replace a folder typed before the saved one was loaded", async () => {
      const store = fakeStore("/saved");
      const restored = new Watcher(store);
      restored.path = "/typed";
      await restored.restore();
      expect(restored.path).toBe("/typed");
      restored.cleanup();
    });

    it("does nothing on restore when no folder was saved", async () => {
      const restored = new Watcher(fakeStore());
      await restored.restore();
      expect(restored.path).toBe("");
      expect(restored.watching).toBe(false);
      restored.cleanup();
    });

    it("saves a folder once watching it started", async () => {
      const store = fakeStore();
      const saving = new Watcher(store);
      saving.path = "/videos/";
      await saving.apply();
      await drainAsync();
      expect(store.saveFolder).toHaveBeenCalledWith("/videos");
      saving.cleanup();
    });

    it("keeps the saved folder when the typed path is no folder", async () => {
      const store = fakeStore();
      const saving = new Watcher(store);
      mockStat.mockRejectedValue(new Error("no such file"));
      saving.path = "/typo";
      await saving.apply();
      await drainAsync();
      expect(store.saveFolder).not.toHaveBeenCalled();
      saving.cleanup();
    });

    it("keeps watching when the folder cannot be saved", async () => {
      const store = fakeStore();
      store.saveFolder.mockRejectedValue(new Error("read-only"));
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      const saving = new Watcher(store);
      saving.path = "/videos";
      await saving.apply();
      await drainAsync();
      expect(saving.watching).toBe(true);
      expect(consoleError).toHaveBeenCalled();
      consoleError.mockRestore();
      saving.cleanup();
    });

    it("forgets the folder when the field is cleared", async () => {
      const store = fakeStore();
      const saving = new Watcher(store);
      saving.path = "";
      await saving.apply();
      expect(store.saveFolder).toHaveBeenCalledWith("");
      saving.cleanup();
    });
  });

  describe("folder not available", () => {
    const RECHECK = 3000;

    /** The stick is not connected: neither it nor the folder on it exist. */
    function unplugged() {
      mockExists.mockResolvedValue(false);
      mockStat.mockRejectedValue(new Error("No such file or directory"));
    }

    function pluggedIn() {
      mockExists.mockResolvedValue(true);
      mockStat.mockResolvedValue(DIRECTORY);
    }

    it("waits for a folder on a drive that is not connected and starts watching once it appears", async () => {
      unplugged();
      await setPath("/Volumes/Stick/videos");
      expect(watcher.waitingForFolder).toBe(true);
      expect(watcher.watching).toBe(false);

      pluggedIn();
      await drainAsync(RECHECK);
      expect(watcher.waitingForFolder).toBe(false);
      expect(watcher.watching).toBe(true);
      expect(watcher.pathError).toBe("");
    });

    it("stops waiting when the field is cleared", async () => {
      unplugged();
      await setPath("/Volumes/Stick/videos");
      await setPath("");
      expect(watcher.waitingForFolder).toBe(false);

      mockStat.mockClear();
      await drainAsync(RECHECK * 2);
      expect(mockStat).not.toHaveBeenCalled();
    });

    it("does not wait for a path that is a file", async () => {
      mockStat.mockResolvedValue(FILE);
      await setPath();
      expect(watcher.waitingForFolder).toBe(false);
    });

    it("waits again when the watched folder disappears, and resumes when it is back", async () => {
      await setPath("/Volumes/Stick/videos");
      expect(watcher.watching).toBe(true);

      mockExists.mockResolvedValue(false);
      mockStat.mockRejectedValue(new Error("No such file or directory"));
      await drainAsync(RECHECK);
      expect(watcher.watching).toBe(false);
      expect(watcher.waitingForFolder).toBe(true);
      expect(watcher.pathError).toBe("Folder not available");

      mockExists.mockResolvedValue(true);
      mockStat.mockResolvedValue(DIRECTORY);
      await drainAsync(RECHECK);
      expect(watcher.watching).toBe(true);
      expect(watcher.waitingForFolder).toBe(false);
      expect(watcher.pathError).toBe("");
    });

    it("keeps finished entries but drops pending ones when the folder disappears", async () => {
      await setPath("/Volumes/Stick/videos");
      watcher.log = [
        { id: 1, filename: "a.mp4", filePath: "/Volumes/Stick/videos/fix/a.mp4", operation: "fix", status: "done" },
        { id: 2, filename: "b.mp4", filePath: "/Volumes/Stick/videos/fix/b.mp4", operation: "fix", status: "error" },
        { id: 3, filename: "c.mp4", filePath: "/Volumes/Stick/videos/fix/c.mp4", operation: "fix", status: "queued" },
      ];
      mockExists.mockResolvedValue(false);
      mockStat.mockRejectedValue(new Error("No such file or directory"));
      await drainAsync(RECHECK);
      expect(watcher.log.map((e) => e.id)).toEqual([1, 2]);
    });

    it("starts the saved folder of a drive that is connected only after the app started", async () => {
      unplugged();
      const restored = new Watcher({ loadFolder: async () => "/Volumes/Stick/videos", saveFolder: async () => {} });
      await restored.restore();
      await drainAsync();
      expect(restored.waitingForFolder).toBe(true);

      pluggedIn();
      await drainAsync(RECHECK);
      expect(restored.watching).toBe(true);
      restored.cleanup();
    });

    it("reports a mistyped folder on the system disk instead of waiting for it", async () => {
      mockExists.mockImplementation(async (p) => String(p) !== "/Users/me/Vidoes");
      mockStat.mockRejectedValue(new Error("No such file or directory"));
      await setPath("/Users/me/Vidoes");
      expect(watcher.waitingForFolder).toBe(false);
      expect(watcher.pathError).toBe("Folder not found");

      mockStat.mockClear();
      await drainAsync(RECHECK * 2);
      expect(mockStat).not.toHaveBeenCalled();
    });

    it("reports a mistyped folder on a connected drive instead of waiting for it", async () => {
      mockExists.mockImplementation(async (p) => String(p) === "/Volumes/Stick");
      mockStat.mockRejectedValue(new Error("No such file or directory"));
      await setPath("/Volumes/Stick/vidoes");
      expect(watcher.waitingForFolder).toBe(false);
      expect(watcher.pathError).toBe("Folder not found");
    });

    it("reports the folder as not found when the drive it waited for has no such folder", async () => {
      unplugged();
      await setPath("/Volumes/Stick/videos");
      expect(watcher.waitingForFolder).toBe(true);

      mockExists.mockImplementation(async (p) => String(p) === "/Volumes/Stick");
      await drainAsync(RECHECK);
      expect(watcher.waitingForFolder).toBe(false);
      expect(watcher.pathError).toBe("Folder not found");
    });

    it("reports a watched folder that was deleted or renamed while its drive stays connected", async () => {
      await setPath("/Volumes/Stick/videos");
      expect(watcher.watching).toBe(true);

      mockExists.mockImplementation(async (p) => String(p) === "/Volumes/Stick");
      mockStat.mockRejectedValue(new Error("No such file or directory"));
      await drainAsync(RECHECK * 2);
      expect(watcher.watching).toBe(false);
      expect(watcher.waitingForFolder).toBe(false);
      expect(watcher.pathError).toBe("Folder not found");
    });

    it("processes the videos that were pending once the folder is back", async () => {
      mockReadDir.mockImplementation(async (p) =>
        String(p) === "/Volumes/Stick/videos/fix" ? [fileEntry("clip.mp4")] : [],
      );
      const present = (p: string | URL) => Promise.resolve(p.toString().endsWith(".mp4") ? FILE : DIRECTORY);
      mockStat.mockImplementation(present);
      let cancel: (() => void) | null = null;
      mockInvoke.mockImplementation((cmd: unknown) => {
        if (cmd === "new_video_job") return Promise.resolve(7);
        if (cmd === "process_video") return new Promise((_, reject) => (cancel = () => reject("Cancelled")));
        if (cmd === "cancel_video") cancel?.();
        return Promise.resolve(undefined);
      });
      await setPath("/Volumes/Stick/videos");
      expect(watcher.log.map((e) => e.status)).toEqual(["processing"]);

      // the drive is ejected
      mockExists.mockResolvedValue(false);
      mockStat.mockRejectedValue(new Error("No such file or directory"));
      await drainAsync(RECHECK);
      expect(mockInvoke).toHaveBeenCalledWith("cancel_video", { jobId: 7 });
      expect(watcher.log).toEqual([]);

      // and connected again
      mockExists.mockResolvedValue(true);
      mockStat.mockImplementation(present);
      await drainAsync(RECHECK);
      await drainAsync();
      expect(watcher.log.map((e) => [e.filename, e.status])).toEqual([["clip.mp4", "processing"]]);
      expect(mockInvoke.mock.calls.filter(([cmd]) => cmd === "process_video")).toHaveLength(2);
    });

    it("does not let the check of a previous folder stop the folder watched now", async () => {
      await setPath("/a");
      await setPath("/b");
      mockExists.mockImplementation(async (p) => !String(p).startsWith("/a"));
      await drainAsync(RECHECK * 2);
      expect(watcher.watching).toBe(true);
      expect(watcher.pathError).toBe("");
    });

    it("stops checking the folder after cleanup", async () => {
      await setPath();
      watcher.cleanup();
      mockExists.mockClear();
      mockStat.mockClear();
      await drainAsync(RECHECK * 2);
      expect(mockExists).not.toHaveBeenCalled();
      expect(mockStat).not.toHaveBeenCalled();
    });
  });

  describe("jobs of a previous page", () => {
    function videoInFix() {
      mockReadDir.mockImplementation(async (p) => (String(p).endsWith("/fix") ? [fileEntry("clip.mp4")] : []));
      mockStat.mockImplementation((path: string | URL) =>
        Promise.resolve(path.toString().endsWith(".mp4") ? FILE : DIRECTORY),
      );
    }

    it("cancels its running job on cleanup, so a reloaded module does not leave ffmpeg running", async () => {
      videoInFix();
      mockInvoke.mockImplementation((cmd: unknown) => {
        if (cmd === "new_video_job") return Promise.resolve(5);
        if (cmd === "process_video") return new Promise(() => {});
        return Promise.resolve(undefined);
      });
      await setPath("/videos");
      expect(watcher.log.map((e) => e.status)).toEqual(["processing"]);
      watcher.cleanup();
      await drainAsync();
      expect(mockInvoke).toHaveBeenCalledWith("cancel_video", { jobId: 5 });
    });

    it("waits for the jobs of a previous page to stop before it starts one", async () => {
      videoInFix();
      let previousStopped!: () => void;
      mockInvoke.mockImplementation((cmd: unknown) => {
        if (cmd === "cancel_all_videos") return new Promise<void>((resolve) => (previousStopped = resolve));
        if (cmd === "process_video") return new Promise(() => {});
        return Promise.resolve(undefined);
      });
      const fresh = new Watcher({ loadFolder: async () => "", saveFolder: async () => {} });
      expect(mockInvoke).toHaveBeenCalledWith("cancel_all_videos");
      fresh.path = "/videos";
      await fresh.apply();
      await drainAsync();
      expect(mockInvoke).not.toHaveBeenCalledWith("new_video_job");

      previousStopped();
      await drainAsync();
      expect(mockInvoke).toHaveBeenCalledWith("new_video_job");
      expect(fresh.log.map((e) => e.status)).toEqual(["processing"]);
      fresh.cleanup();
    });
  });

  describe("progress", () => {
    type Progress = { processed: number; total: number | null };

    it("keeps the progress ffmpeg reports on the entry being processed", async () => {
      mockReadDir.mockImplementation(async (p) => (String(p).endsWith("/fix") ? [fileEntry("clip.mp4")] : []));
      mockStat.mockImplementation((path: string | URL) =>
        Promise.resolve(path.toString().endsWith(".mp4") ? FILE : DIRECTORY),
      );
      let channel!: { onmessage: (p: Progress) => void };
      mockInvoke.mockImplementation((cmd: unknown, args: unknown) => {
        if (cmd !== "process_video") return Promise.resolve(undefined);
        channel = (args as { onProgress: typeof channel }).onProgress;
        return new Promise(() => {});
      });
      const before = Date.now();
      await setPath("/videos");
      expect(watcher.log[0].progress).toBeUndefined();

      channel.onmessage({ processed: 30, total: 120 });
      expect(watcher.log[0].progress).toMatchObject({ processed: 30, total: 120 });
      expect(watcher.log[0].progress!.startedAt).toBeGreaterThanOrEqual(before);
    });
  });
});
