import { describe, expect, it } from "vitest";
import { checkSegment, segmentPath, segmentsFolder, videoFolder } from "./cutter-segments";

describe("segment paths", () => {
  it("puts segments into a folder named like the video", () => {
    expect(videoFolder("/v/clip.mp4")).toBe("/v/");
    expect(segmentsFolder("/v/clip.mp4")).toBe("/v/clip");
    expect(segmentPath("/v/clip.mp4", 2)).toBe("/v/clip/clip 2.mp4");
  });

  it("keeps dots in names and folders", () => {
    expect(segmentPath("/v.1/my.best clip.MKV", 1)).toBe("/v.1/my.best clip/my.best clip 1.MKV");
  });

  it("splits at backslashes only in Windows paths", () => {
    expect(segmentPath("C:\\v\\clip.mp4", 1)).toBe("C:\\v\\clip/clip 1.mp4");
    expect(segmentPath("\\\\nas\\v\\clip.mp4", 1)).toBe("\\\\nas\\v\\clip/clip 1.mp4");
    expect(segmentPath("/v/a\\b.mp4", 1)).toBe("/v/a\\b/a\\b 1.mp4");
  });
});

describe("checkSegment", () => {
  it("returns the times of a valid segment", () => {
    expect(checkSegment("130", "2:45", 600).range).toEqual({ start: 90, end: 165 });
    expect(checkSegment("130", "2:45", null).range).toEqual({ start: 90, end: 165 });
  });

  it("ends at the end of the video at the latest", () => {
    expect(checkSegment("0", "10:00", 61.5).range).toEqual({ start: 0, end: 61.5 });
  });

  it("does not mark empty fields, but has no range", () => {
    expect(checkSegment("", "", 60)).toEqual({
      range: null,
      problem: "start is missing",
      startInvalid: false,
      endInvalid: false,
    });
  });

  it("marks the field that is wrong", () => {
    expect(checkSegment("x", "10", 60)).toMatchObject({ range: null, startInvalid: true, endInvalid: false });
    expect(checkSegment("10", "x", 60)).toMatchObject({ range: null, startInvalid: false, endInvalid: true });
    expect(checkSegment("10", "10", 60)).toMatchObject({ range: null, startInvalid: false, endInvalid: true });
    expect(checkSegment("60", "70", 60)).toMatchObject({ range: null, startInvalid: true, endInvalid: false });
  });
});
