import { Channel, invoke } from "@tauri-apps/api/core";
import { stat } from "@tauri-apps/plugin-fs";
import { isVideoPath } from "../constants";
import { errMsg } from "../utils/errors";
import { expandHome } from "../utils/home";
import type { JobProgress } from "../utils/progress";
import { formatTimecode, parseTimecode } from "../utils/timecode";
import { checkSegment, segmentPath, segmentsFolder, videoFolder } from "./cutter-segments";
import { home } from "./home.svelte";

export type SegmentField = "start" | "end";

export interface Segment {
  id: number;
  /** The times as typed */
  start: string;
  end: string;
  /** idle: not cut yet with these times */
  status: "idle" | "queued" | "processing" | "done" | "error";
  progress?: JobProgress;
  message?: string;
}

/** Cuts segments out of a video, each into its own file (see segmentPath). */
export class Cutter {
  /** The video field's text as typed */
  path = $state("");
  private _video = $state("");
  /** The loaded video; "" if there is none */
  readonly video = $derived(this._video);
  private _pathError = $state("");
  readonly pathError = $derived(this._pathError);
  private _duration: number | null = $state(null);
  /** Length of the video in seconds; null if unknown */
  readonly duration = $derived(this._duration);

  segments: Segment[] = $state([]);
  /** The segment that setStart and setEnd change */
  activeId = $state(0);
  /** Encode again to start exactly at the start time, instead of at the keyframe before it */
  exact = $state(false);

  private _running = $state(false);
  readonly running = $derived(this._running);
  /** Why nothing could be cut, e.g. that ffmpeg is missing */
  error = $state("");

  readonly checks = $derived(this.segments.map((s) => checkSegment(s.start, s.end, this._duration)));
  /** The first thing that is wrong with the segments, "" if they can be cut */
  readonly problem = $derived.by(() => {
    const index = this.checks.findIndex((check) => check.range === null);
    return index === -1 ? "" : `Segment ${index + 1}: ${this.checks[index].problem}`;
  });
  readonly canCut = $derived(this._video !== "" && !this._running && this.problem === "");

  private _nextId = 1;
  private _generation = 0;
  /** The video the segments were entered for: they survive a typo in the path */
  private _segmentsFor = "";
  private _cancelled = false;
  private _jobId: Promise<number> | null = null;

  constructor() {
    this._resetSegments();
  }

  readonly cleanup = () => {
    this._generation++;
    void this.cancel();
  };

  private _resetSegments() {
    this.segments = [];
    this.addSegment();
  }

  /** Loads the video in `path`; one that is loaded already stays as it is. */
  async load() {
    if (this._running) return;
    const path = expandHome(this.path.trim(), home.dir);
    if (path === this._video && !this._pathError) return;
    const generation = ++this._generation;
    this._video = "";
    this._pathError = "";
    this._duration = null;
    this.error = "";
    if (!path) return;
    try {
      const info = await stat(path).catch(() => null);
      if (generation !== this._generation) return;
      if (!info) throw new Error("Video not found");
      if (!info.isFile || !isVideoPath(path)) throw new Error("Not a video");
      // without a preview or a known length the video can still be cut
      const [, duration] = await Promise.all([
        invoke("allow_video_preview", { path }).catch((e: unknown) => console.error(e)),
        invoke<number>("get_video_duration", { path }).catch(() => null),
      ]);
      if (generation !== this._generation) return;
      if (path !== this._segmentsFor) this._resetSegments();
      this._segmentsFor = path;
      this._duration = duration !== null && Number.isFinite(duration) && duration > 0 ? duration : null;
      this._video = path;
    } catch (e) {
      if (generation === this._generation) this._pathError = errMsg(e);
    }
  }

  /** Adds an empty segment at the end and makes it the active one. */
  addSegment() {
    if (this._running) return;
    const id = this._nextId++;
    this.segments.push({ id, start: "", end: "", status: "idle" });
    this.activeId = id;
  }

  /** Removes a segment; the last one is emptied instead. */
  removeSegment(id: number) {
    if (this._running) return;
    const index = this.segments.findIndex((s) => s.id === id);
    if (index === -1) return;
    this.segments.splice(index, 1);
    // the numbers of those behind it changed, and with them their files
    for (const segment of this.segments.slice(index)) this._setIdle(segment);
    if (this.segments.length === 0) this.addSegment();
    else if (this.activeId === id) this.activeId = this.segments[Math.min(index, this.segments.length - 1)].id;
  }

  private _setIdle(segment: Segment) {
    segment.status = "idle";
    segment.progress = undefined;
    segment.message = undefined;
  }

  /** Sets a time as typed; it is then no longer the one that was cut. */
  setText(segment: Segment, field: SegmentField, text: string) {
    if (this._running) return;
    segment[field] = text;
    this._setIdle(segment);
  }

  private _setActive(field: SegmentField, seconds: number) {
    const segment = this.segments.find((s) => s.id === this.activeId);
    if (segment) this.setText(segment, field, formatTimecode(seconds));
  }

  setStart(seconds: number) {
    this._setActive("start", seconds);
  }

  setEnd(seconds: number) {
    this._setActive("end", seconds);
  }

  /** Writes a typed time in full (`130` → `0:01:30`). Returns it in seconds, null if it is none. */
  normalize(segment: Segment, field: SegmentField): number | null {
    const seconds = parseTimecode(segment[field]);
    // not through setText: the time is still the same
    if (seconds !== null) segment[field] = formatTimecode(seconds);
    return seconds;
  }

  /** Moves a time by `delta` seconds within the video and returns it. */
  step(segment: Segment, field: SegmentField, delta: number): number {
    const moved = Math.max(0, (parseTimecode(segment[field]) ?? 0) + delta);
    const seconds = this._duration === null ? moved : Math.min(moved, this._duration);
    this.setText(segment, field, formatTimecode(seconds));
    return seconds;
  }

  /** Cuts all segments one after the other, replacing the files of an earlier cut. */
  async cut() {
    if (!this.canCut) return;
    const video = this._video;
    const exact = this.exact;
    const ranges = this.checks.map((check) => check.range);
    this._running = true;
    this._cancelled = false;
    this.error = "";
    for (const segment of this.segments) {
      this._setIdle(segment);
      segment.status = "queued";
    }
    try {
      await invoke("check_ffmpeg");
      for (const [index, segment] of this.segments.entries()) {
        if (this._cancelled) break;
        const range = ranges[index];
        if (range)
          await this._cutSegment(segment, { input: video, output: segmentPath(video, index + 1), ...range, exact });
      }
    } catch (e) {
      this.error = errMsg(e);
    } finally {
      for (const segment of this.segments) if (segment.status === "queued") this._setIdle(segment);
      this._running = false;
    }
  }

  private async _cutSegment(
    segment: Segment,
    args: { input: string; output: string; start: number; end: number; exact: boolean },
  ) {
    segment.status = "processing";
    const startedAt = Date.now();
    const onProgress = new Channel<{ processed: number; total: number }>();
    onProgress.onmessage = ({ processed, total }) => {
      if (segment.status === "processing") segment.progress = { processed, total, startedAt };
    };
    try {
      const jobId = invoke<number>("new_video_job");
      this._jobId = jobId;
      await invoke("cut_video", { jobId: await jobId, ...args, onProgress });
      segment.status = "done";
    } catch (e) {
      segment.status = "error";
      segment.message = errMsg(e);
    } finally {
      this._jobId = null;
    }
  }

  /** Stops the running cut; segments already cut stay. */
  async cancel() {
    if (!this._running) return;
    this._cancelled = true;
    const jobId = await this._jobId?.catch(() => null);
    // the backend remembers a cancel that arrives before cut_video
    if (jobId != null) await invoke("cancel_video", { jobId }).catch(() => {});
  }

  /** Shows the folder of the segments in the file browser, or the video's own before the first cut. */
  async showFolder() {
    const video = this._video;
    if (!video) return;
    const hasSegments = await stat(segmentsFolder(video)).then(
      (info) => info.isDirectory,
      () => false,
    );
    await invoke("open_folder", { path: hasSegments ? segmentsFolder(video) : videoFolder(video) });
  }
}
