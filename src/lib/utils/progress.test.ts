import { describe, expect, it } from "vitest";
import { describeProgress } from "./progress";

const START = 1_000_000;
const at = (seconds: number) => START + seconds * 1000;

describe("describeProgress", () => {
  it("gives the share of the video processed", () => {
    expect(describeProgress({ processed: 30, total: 120, startedAt: START }, at(2))).toEqual({
      fraction: 0.25,
      label: "25 %",
    });
  });

  it("estimates the time left from the time taken so far", () => {
    // a quarter in 60 s: three quarters take another 180 s
    expect(describeProgress({ processed: 30, total: 120, startedAt: START }, at(60)).label).toBe("25 % · ~3 min left");
  });

  it("gives no estimate in the first seconds, while it would still jump around", () => {
    expect(describeProgress({ processed: 60, total: 120, startedAt: START }, at(4)).label).toBe("50 %");
  });

  it("gives no estimate before ffmpeg got anywhere", () => {
    expect(describeProgress({ processed: 0, total: 120, startedAt: START }, at(30)).label).toBe("0 %");
  });

  it("counts seconds, minutes and hours left", () => {
    const left = (seconds: number) => {
      // half done after `seconds`: as much again is left
      const { label } = describeProgress({ processed: 50, total: 100, startedAt: START }, at(seconds));
      return label.replace("50 % · ", "");
    };
    expect(left(42)).toBe("~42 s left");
    expect(left(150)).toBe("~3 min left");
    expect(left(4000)).toBe("~1 h 7 min left");
  });

  it("never goes beyond 100 %", () => {
    expect(describeProgress({ processed: 125, total: 120, startedAt: START }, at(60))).toEqual({
      fraction: 1,
      label: "100 %",
    });
  });

  it("shows the processed time when the length of the video is unknown", () => {
    expect(describeProgress({ processed: 83, total: null, startedAt: START }, at(60))).toEqual({
      fraction: null,
      label: "1:23 processed",
    });
    expect(describeProgress({ processed: 3725, total: null, startedAt: START }, at(60)).label).toBe(
      "1:02:05 processed",
    );
  });
});
