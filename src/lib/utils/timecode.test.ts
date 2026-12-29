import { describe, expect, it } from "vitest";
import { formatTimecode, parseTimecode } from "./timecode";

describe("parseTimecode", () => {
  it.each([
    ["45", 45],
    ["90", 90],
    ["130", 90],
    ["10245", 3765],
    ["1:30", 90],
    ["75:00", 4500],
    ["00:01:30", 90],
    [" 1:02:45.5 ", 3765.5],
    ["1:30,25", 90.25],
    ["130.5", 90.5],
    ["0", 0],
  ])("reads %s", (text, seconds) => {
    expect(parseTimecode(text)).toBeCloseTo(seconds, 6);
  });

  it.each(["", "abc", "1:", ":30", "1:75", "190", "1:60:00", "1:2:3:4", "-5", "1.2.3", "1e3"])("rejects %s", (text) => {
    expect(parseTimecode(text)).toBeNull();
  });
});

describe("formatTimecode", () => {
  it.each([
    [0, "0:00:00"],
    [90, "0:01:30"],
    [3765.5, "1:02:45.5"],
    [1.04, "0:00:01.04"],
    [59.999, "0:01:00"],
    [-1, "0:00:00"],
  ])("formats %s", (seconds, text) => {
    expect(formatTimecode(seconds)).toBe(text);
  });

  it("is read back as the same time", () => {
    for (const seconds of [0, 7.04, 61.5, 3599.99, 36000]) {
      expect(parseTimecode(formatTimecode(seconds))).toBeCloseTo(seconds, 6);
    }
  });
});
