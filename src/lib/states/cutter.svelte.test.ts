// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-fs", () => ({ stat: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  Channel: class {
    onmessage: (message: unknown) => void = () => {};
  },
}));

import { invoke } from "@tauri-apps/api/core";
import { stat } from "@tauri-apps/plugin-fs";
import { Cutter } from "./cutter.svelte";

const mockStat = vi.mocked(stat);
const mockInvoke = vi.mocked(invoke);
const FILE = { isFile: true, isDirectory: false } as Awaited<ReturnType<typeof stat>>;

const FOLDER = { isFile: false, isDirectory: true } as typeof FILE;

type CutArgs = {
  onProgress: { onmessage: (message: unknown) => void };
  jobId: number;
  input: string;
  output: string;
  start: number;
  end: number;
  exact: boolean;
};

describe("Cutter", () => {
  let cutter: Cutter;
  let cuts: CutArgs[];
  /** Stands in for the backend's cut_video */
  let cutVideo: (args: CutArgs) => Promise<void>;
  let cancelled: number[];
  let ffmpeg: () => Promise<void>;
  let duration: () => Promise<number>;

  beforeEach(async () => {
    cuts = [];
    cancelled = [];
    cutVideo = async () => {};
    ffmpeg = async () => {};
    duration = async () => 600;
    let nextJob = 1;
    mockStat.mockReset().mockResolvedValue(FILE);
    mockInvoke.mockReset().mockImplementation(async (command, args) => {
      if (command === "get_video_duration") return duration();
      if (command === "check_ffmpeg") return ffmpeg();
      if (command === "new_video_job") return nextJob++;
      if (command === "cancel_video") cancelled.push((args as { jobId: number }).jobId);
      if (command === "cut_video") {
        const cut = args as unknown as CutArgs;
        cuts.push(cut);
        return cutVideo(cut);
      }
      return undefined;
    });
    cutter = new Cutter();
    await open("/v/clip.mp4");
  });

  async function open(path: string) {
    cutter.path = path;
    await cutter.load();
  }

  function fill(...times: [string, string][]) {
    times.forEach(([start, end], index) => {
      if (index >= cutter.segments.length) cutter.addSegment();
      cutter.setText(cutter.segments[index], "start", start);
      cutter.setText(cutter.segments[index], "end", end);
    });
  }

  const statuses = () => cutter.segments.map((s) => s.status);

  it("starts with one empty segment, which cannot be cut", async () => {
    expect(cutter.duration).toBe(600);
    expect(cutter.segments).toHaveLength(1);
    expect(cutter.problem).toBe("Segment 1: start is missing");
    await cutter.cut();
    expect(cuts).toEqual([]);
  });

  it("cuts the segments in order into the video's folder", async () => {
    fill(["130", "245"], ["5:00", "99:00"]);
    await cutter.cut();
    expect(cuts).toMatchObject([
      { input: "/v/clip.mp4", output: "/v/clip/clip 1.mp4", start: 90, end: 165, exact: false },
      { input: "/v/clip.mp4", output: "/v/clip/clip 2.mp4", start: 300, end: 600, exact: false },
    ]);
    expect(statuses()).toEqual(["done", "done"]);
    expect(cutter.running).toBe(false);
  });

  it("cuts into the same files again after a change", async () => {
    fill(["10", "20"]);
    await cutter.cut();
    cutter.setText(cutter.segments[0], "start", "11");
    expect(statuses()).toEqual(["idle"]);
    cutter.exact = true;
    await cutter.cut();
    expect(cuts[1]).toMatchObject({ output: cuts[0].output, start: 11, exact: true });
  });

  it("goes on with the other segments when one fails", async () => {
    fill(["10", "20"], ["30", "40"]);
    cutVideo = async ({ start }) => {
      if (start === 10) throw "Disk full";
    };
    await cutter.cut();
    expect(statuses()).toEqual(["error", "done"]);
    expect(cutter.segments[0].message).toBe("Disk full");
  });

  it("stops everything on cancel", async () => {
    fill(["10", "20"], ["30", "40"]);
    let fail: (reason: string) => void = () => {};
    cutVideo = () => new Promise((_, reject) => (fail = reject));
    const running = cutter.cut();
    await vi.waitFor(() => expect(cuts).toHaveLength(1));
    await cutter.cancel();
    expect(cancelled).toEqual([cuts[0].jobId]);
    fail("Cancelled");
    await running;
    expect(cuts).toHaveLength(1);
    expect(statuses()).toEqual(["error", "idle"]);
  });

  it("reports a missing ffmpeg", async () => {
    fill(["10", "20"]);
    ffmpeg = async () => {
      throw "no ffmpeg";
    };
    await cutter.cut();
    expect(cutter.error).toBe("no ffmpeg");
    expect(statuses()).toEqual(["idle"]);
  });

  it("does not change segments while cutting", async () => {
    fill(["10", "20"]);
    let finish = () => {};
    cutVideo = () => new Promise((resolve) => (finish = resolve));
    const running = cutter.cut();
    await vi.waitFor(() => expect(cuts).toHaveLength(1));
    cutter.setStart(5);
    cutter.addSegment();
    cutter.removeSegment(cutter.segments[0].id);
    await open("/v/other.mp4");
    expect(cutter.video).toBe("/v/clip.mp4");
    expect(cutter.segments.map((s) => s.start)).toEqual(["10"]);
    finish();
    await running;
  });

  it("sets the times of the active segment", () => {
    fill(["10", "20"]);
    cutter.addSegment();
    cutter.setStart(90.04);
    cutter.setEnd(100);
    expect(cutter.segments.map((s) => [s.start, s.end])).toEqual([
      ["10", "20"],
      ["0:01:30.04", "0:01:40"],
    ]);
    cutter.activeId = cutter.segments[0].id;
    cutter.setStart(5);
    expect(cutter.segments[0].start).toBe("0:00:05");
  });

  it("steps within the video and normalizes typed times", () => {
    fill(["130", "9:59"]);
    const [segment] = cutter.segments;
    expect(cutter.step(segment, "end", 10)).toBe(600);
    expect(cutter.step(segment, "start", -100)).toBe(0);
    cutter.setText(segment, "start", "130");
    expect(cutter.normalize(segment, "start")).toBe(90);
    expect(segment.start).toBe("0:01:30");
  });

  it("forgets the result of segments that get another number", async () => {
    fill(["10", "20"], ["30", "40"], ["50", "60"]);
    await cutter.cut();
    cutter.removeSegment(cutter.segments[1].id);
    expect(statuses()).toEqual(["done", "idle"]);
  });

  it("starts over for another video, but keeps the segments after a typo in the path", async () => {
    fill(["10", "20"]);
    mockStat.mockRejectedValueOnce(new Error("missing"));
    await open("/v/clp.mp4");
    expect(cutter.pathError).toBe("Video not found");
    expect(cutter.canCut).toBe(false);
    await open("/v/clip.mp4");
    expect(cutter.segments[0].start).toBe("10");
    await open("/v/other.mp4");
    expect(cutter.segments.map((s) => s.start)).toEqual([""]);
  });

  it("ignores the answer for a video that was replaced meanwhile", async () => {
    let answer: (info: typeof FILE) => void = () => {};
    mockStat.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const slow = open("/v/slow.mp4");
    await open("/v/fast.mp4");
    answer(FILE);
    await slow;
    expect(cutter.video).toBe("/v/fast.mp4");
  });

  it("rejects files that are no videos", async () => {
    await open("/v/notes.txt");
    expect(cutter.pathError).toBe("Not a video");
  });

  it("shows how far the running segment got, and nothing once it is done", async () => {
    fill(["10", "20"]);
    let finish = () => {};
    cutVideo = () => new Promise((resolve) => (finish = resolve));
    const running = cutter.cut();
    await vi.waitFor(() => expect(cuts).toHaveLength(1));
    cuts[0].onProgress.onmessage({ processed: 4, total: 10 });
    expect(cutter.segments[0].progress).toMatchObject({ processed: 4, total: 10 });
    finish();
    await running;
    cuts[0].onProgress.onmessage({ processed: 5, total: 10 }); // a late report
    expect(cutter.segments[0].progress).toMatchObject({ processed: 4 });
    expect(statuses()).toEqual(["done"]);
  });

  it("cuts a video of unknown length as typed", async () => {
    duration = async () => {
      throw "no ffprobe";
    };
    await open("/v/other.mkv");
    expect(cutter.duration).toBeNull();
    fill(["10", "99:00"]);
    await cutter.cut();
    expect(cuts).toMatchObject([{ input: "/v/other.mkv", start: 10, end: 5940 }]);
  });

  it("allows the player to read the loaded video only", async () => {
    await open("/v/missing.txt");
    const allowed = mockInvoke.mock.calls.filter(([command]) => command === "allow_video_preview");
    expect(allowed.map(([, args]) => args)).toEqual([{ path: "/v/clip.mp4" }]);
  });

  it("shows the segments' folder, or the video's before the first cut", async () => {
    mockStat.mockRejectedValueOnce(new Error("missing"));
    await cutter.showFolder();
    expect(mockInvoke).toHaveBeenLastCalledWith("open_folder", { path: "/v/" });
    mockStat.mockResolvedValueOnce(FOLDER);
    await cutter.showFolder();
    expect(mockInvoke).toHaveBeenLastCalledWith("open_folder", { path: "/v/clip" });
  });
});
