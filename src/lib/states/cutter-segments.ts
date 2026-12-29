import { parseTimecode } from "../utils/timecode";

/** Folder, name without extension, and extension (with its dot) of a video's path */
function splitPath(path: string) {
  // elsewhere than on Windows a backslash is an ordinary character of a name
  const windows = /^(?:[A-Za-z]:|\\\\)/.test(path);
  const slash = Math.max(path.lastIndexOf("/"), windows ? path.lastIndexOf("\\") : -1);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const end = dot > 0 ? dot : name.length;
  return { folder: path.slice(0, slash + 1), stem: name.slice(0, end), extension: name.slice(end) };
}

/** The folder the video is in, with the slash at its end */
export function videoFolder(video: string): string {
  return splitPath(video).folder;
}

/** The folder the segments of `video` go to: next to it, named like it without the extension */
export function segmentsFolder(video: string): string {
  const { folder, stem } = splitPath(video);
  return `${folder}${stem}`;
}

/** The file of segment `number` (from 1): `clip.mp4` → `clip/clip 1.mp4` */
export function segmentPath(video: string, number: number): string {
  const { stem, extension } = splitPath(video);
  return `${segmentsFolder(video)}/${stem} ${number}${extension}`;
}

export interface SegmentCheck {
  /** The times to cut in seconds; null while something is wrong */
  range: { start: number; end: number } | null;
  startInvalid: boolean;
  endInvalid: boolean;
  /** What is wrong, "" if nothing */
  problem: string;
}

/** Checks a segment's times as typed. An end behind the end of the video means its end. */
export function checkSegment(startText: string, endText: string, duration: number | null): SegmentCheck {
  const failed = (problem: string, startInvalid: boolean, endInvalid: boolean): SegmentCheck => ({
    range: null,
    problem,
    // an empty field is not wrong yet, only missing
    startInvalid: startInvalid && startText.trim() !== "",
    endInvalid: endInvalid && endText.trim() !== "",
  });
  const start = parseTimecode(startText);
  const typedEnd = parseTimecode(endText);
  if (start === null || typedEnd === null) {
    const missing = start === null ? startText.trim() === "" : endText.trim() === "";
    const field = start === null ? "start" : "end";
    return failed(missing ? `${field} is missing` : `${field} is not a time`, start === null, typedEnd === null);
  }
  if (duration !== null && start >= duration) return failed("start is after the end of the video", true, false);
  const end = duration === null ? typedEnd : Math.min(typedEnd, duration);
  if (end <= start) return failed("end must be after the start", false, true);
  return { range: { start, end }, problem: "", startInvalid: false, endInvalid: false };
}
