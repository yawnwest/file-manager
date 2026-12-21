import { describe, expect, it } from "vitest";
import { volumeRoot } from "./volume-root";

describe("volumeRoot", () => {
  it("finds a drive mounted by macOS", () => {
    expect(volumeRoot("/Volumes/Stick/videos")).toBe("/Volumes/Stick");
    expect(volumeRoot("/Volumes/My Stick")).toBe("/Volumes/My Stick");
  });

  it("finds a drive mounted on Linux", () => {
    expect(volumeRoot("/media/yawn/STICK/videos")).toBe("/media/yawn/STICK");
    expect(volumeRoot("/run/media/yawn/STICK/videos")).toBe("/run/media/yawn/STICK");
    expect(volumeRoot("/mnt/usb/videos")).toBe("/mnt/usb");
  });

  it("finds a Windows drive or network share", () => {
    expect(volumeRoot("E:\\videos")).toBe("E:/");
    expect(volumeRoot("e:/videos")).toBe("e:/");
    expect(volumeRoot("E:")).toBe("E:/");
    expect(volumeRoot("\\\\server\\share\\videos")).toBe("//server/share");
  });

  it("finds none for a folder on the system disk", () => {
    expect(volumeRoot("/Users/yawn/Videos")).toBeNull();
    expect(volumeRoot("/home/yawn/videos")).toBeNull();
    expect(volumeRoot("/Volumes")).toBeNull();
    expect(volumeRoot("/media/yawn")).toBeNull();
  });
});
