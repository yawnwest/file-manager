import { describe, expect, it } from "vitest";
import { isVideoPath } from "../constants";
import {
  applyRename,
  groupNames,
  patternError,
  computeNewName,
  formatDuration,
  groupByDepthDeepestFirst,
  sourcesNeedingTempName,
  tempRenamePath,
} from "./organizer-rename";
import type { Entry } from "./organizer-types";

function entry(path: string, isFile = true): Entry {
  return { path, isFile, ignored: false };
}

describe("isVideoPath", () => {
  it("recognizes common video extensions", () => {
    expect(isVideoPath("clip.mov")).toBe(true);
    expect(isVideoPath("movie.mp4")).toBe(true);
  });

  it("rejects non-video files", () => {
    expect(isVideoPath("notes.txt")).toBe(false);
    expect(isVideoPath("README")).toBe(false);
  });
});

describe("applyRename", () => {
  it("replaces named capture groups in the pattern", () => {
    const regex = /(?<year>\d{4})-(?<month>\d{2})/;
    expect(applyRename("2024-03.txt", true, regex, "$<month>_$<year>")).toBe("03_2024.txt");
  });

  it("returns null when regex does not match", () => {
    const regex = /(?<year>\d{4})/;
    expect(applyRename("no-year.txt", true, regex, "$<year>")).toBeNull();
  });

  it("preserves file extension for files", () => {
    const regex = /(?<stem>[^.]+)/;
    expect(applyRename("report.pdf", true, regex, "renamed_$<stem>")).toBe("renamed_report.pdf");
  });

  it("does not append extension for folders", () => {
    const regex = /(?<name>.+)/;
    expect(applyRename("my-folder", false, regex, "renamed_$<name>")).toBe("renamed_my-folder");
  });

  it("treats dotfiles as having no extension", () => {
    const regex = /(?<name>.+)/;
    expect(applyRename(".gitignore", true, regex, "new_$<name>")).toBe("new_.gitignore");
  });

  it("does not append extension when the renamed stem already contains it", () => {
    // /(?<name>.+)/ captures ".eslintrc.json" → newStem = "new_.eslintrc.json" → extension should not be duplicated
    const regex = /(?<name>.+)/;
    expect(applyRename(".eslintrc.json", true, regex, "new_$<name>")).toBe("new_.eslintrc.json");
  });

  it("correctly renames dotfile with extension when regex excludes the extension", () => {
    const regex = /(?<stem>.eslintrc)\.[^.]+$/;
    expect(applyRename(".eslintrc.json", true, regex, "new_$<stem>")).toBe("new_.eslintrc.json");
  });

  it("replaces missing optional groups with empty string", () => {
    const regex = /(?<a>\d+)(-(?<b>\d+))?/;
    expect(applyRename("42.txt", true, regex, "$<a>_$<b>")).toBe("42_.txt");
  });

  it("handles multiple occurrences of the same placeholder", () => {
    const regex = /(?<word>\w+)/;
    expect(applyRename("hello.txt", true, regex, "$<word>-$<word>")).toBe("hello-hello.txt");
  });

  it("returns pattern as-is when regex has no named groups and matches", () => {
    const regex = /\d+/;
    expect(applyRename("123.txt", true, regex, "fixed")).toBe("fixed.txt");
  });

  it("replaces $<filename> with the stem of a file", () => {
    const regex = /.*/;
    expect(applyRename("report.pdf", true, regex, "$<filename>-copy")).toBe("report-copy.pdf");
  });

  it("replaces $<filename> with the full name for folders", () => {
    const regex = /.*/;
    expect(applyRename("my-folder", false, regex, "$<filename>-copy")).toBe("my-folder-copy");
  });

  it("replaces $<filename> with full name for dotfiles (no extension)", () => {
    const regex = /.*/;
    expect(applyRename(".gitignore", true, regex, "$<filename>-copy")).toBe(".gitignore-copy");
  });

  it("replaces $<filename> alongside named groups", () => {
    const regex = /(?<n>\d+)/;
    expect(applyRename("report42.txt", true, regex, "$<filename>_$<n>")).toBe("report42_42.txt");
  });

  it("replaces $<length> with [[hh-mm-ss]] in the result", () => {
    const regex = /(?<stem>.+)\.mov/;
    expect(applyRename("clip.mov", true, regex, "$<stem>_$<length>", "01-02-03")).toBe("clip_[[01-02-03]].mov");
  });

  it("does not append extension when the renamed stem already contains it", () => {
    const regex = /(?<name>.*)/;
    expect(applyRename("clip 9.mp4", true, regex, "$<name>")).toBe("clip 9.mp4");
  });

  it("returns null for non-video files when $<length> is used", () => {
    const regex = /(?<stem>.+)\.txt/;
    expect(applyRename("doc.txt", true, regex, "$<stem>_$<length>", "01-02-03")).toBeNull();
  });
});

describe("applyRename edge cases", () => {
  it("replaces path separators from the pattern, so a rename never moves the entry", () => {
    expect(applyRename("a.jpg", true, /(?<s>a)/, "x/$<s>\\y")).toBe("x_a_y.jpg");
  });

  it("returns null instead of an empty name, which would leave only the extension (a hidden file)", () => {
    expect(applyRename("b.jpg", true, /.*/, "")).toBeNull();
    expect(applyRename("b.jpg", true, /(?<x>a)?b/, "$<x>")).toBeNull();
    expect(applyRename("dir", false, /.*/, "")).toBeNull();
  });

  it("returns null for the special names . and ..", () => {
    expect(applyRename("dir", false, /.*/, ".")).toBeNull();
    expect(applyRename("dir", false, /.*/, "..")).toBeNull();
  });
});

describe("formatDuration", () => {
  it("formats as hh-mm-ss", () => expect(formatDuration(3723)).toBe("01-02-03"));

  it("rounds to whole seconds and carries over", () => {
    expect(formatDuration(59.4)).toBe("00-00-59");
    expect(formatDuration(59.6)).toBe("00-01-00");
    expect(formatDuration(3599.6)).toBe("01-00-00");
  });

  it("keeps hours beyond 99", () => expect(formatDuration(360000)).toBe("100-00-00"));

  it("treats negative values as zero", () => expect(formatDuration(-3)).toBe("00-00-00"));
});

describe("computeNewName", () => {
  it("returns null when regex is null", () => {
    expect(computeNewName(entry("/some/file.txt"), null, "$<name>")).toBeNull();
  });

  it("extracts filename from path and applies rename", () => {
    const regex = /(?<stem>.+)\..+/;
    expect(computeNewName(entry("/a/b/report.txt"), regex, "new_$<stem>")).toBe("new_report.txt");
  });

  it("works for folders", () => {
    const regex = /(?<name>.+)/;
    expect(computeNewName(entry("/a/b/my-folder", false), regex, "renamed_$<name>")).toBe("renamed_my-folder");
  });

  it("returns null when path yields no filename", () => {
    const regex = /(?<name>.+)/;
    // A trailing slash makes pop() return an empty string
    expect(computeNewName(entry("/a/b/", true), regex, "$<name>")).toBeNull();
  });

  it("returns null when filename does not match regex", () => {
    const regex = /(?<year>\d{4})/;
    expect(computeNewName(entry("/a/b/readme.md"), regex, "$<year>")).toBeNull();
  });

  it("injects duration for video entries when available", () => {
    const regex = /(?<stem>.+)\.mov/;
    expect(computeNewName(entry("/a/b/clip.mov"), regex, "$<stem>_$<length>", "01-02-03")).toBe(
      "clip_[[01-02-03]].mov",
    );
  });
});

describe("sourcesNeedingTempName", () => {
  it("returns nothing when no target is another rename's source", () => {
    expect(
      sourcesNeedingTempName([
        ["/a", "/x"],
        ["/b", "/y"],
      ]),
    ).toEqual(new Set());
  });

  it("parks both sides of a swap", () => {
    expect(
      sourcesNeedingTempName([
        ["/x-y", "/y-x"],
        ["/y-x", "/x-y"],
      ]),
    ).toEqual(new Set(["/x-y", "/y-x"]));
  });

  it("parks a source whose name only changes in letter case", () => {
    expect(sourcesNeedingTempName([["/dir/photo.JPG", "/dir/Photo.JPG"]])).toEqual(new Set(["/dir/photo.JPG"]));
  });

  it("parks only the source that a chain moves onto", () => {
    expect(
      sourcesNeedingTempName([
        ["/a", "/b"],
        ["/b", "/c"],
      ]),
    ).toEqual(new Set(["/b"]));
  });
});

describe("tempRenamePath", () => {
  it("keeps the directory and makes each name unique", () => {
    const first = tempRenamePath("/dir/a.txt");
    expect(first).toMatch(/^\/dir\/a\.txt\.fm-renaming-[0-9a-f]{8}$/);
    expect(tempRenamePath("/dir/a.txt")).not.toBe(first);
  });
});

describe("groupByDepthDeepestFirst", () => {
  it("returns the deepest level first and keeps order within a level", () => {
    const paths = ["a", "a/b", "c", "a/b/x", "a/d"];
    expect(groupByDepthDeepestFirst(paths, (p) => p)).toEqual([["a/b/x"], ["a/b", "a/d"], ["a", "c"]]);
  });

  it("returns no levels for no items", () => {
    expect(groupByDepthDeepestFirst([], (p: string) => p)).toEqual([]);
  });
});

describe("groupNames", () => {
  it("lists the named groups in order", () =>
    expect(groupNames("(?<show>.+)_(?<episode>S\\d\\dE\\d\\d)")).toEqual(["show", "episode"]));

  it("ignores lookbehinds and unnamed groups", () => expect(groupNames("(?<=x)(a)(?:b)(?<!y)")).toEqual([]));

  // the snippet buttons are keyed by name: a name listed twice crashed the page ("500 Internal Error")
  it("lists a name only once, even if the pattern (invalidly) uses it twice", () =>
    expect(groupNames("(?<episode>S\\d\\dE\\d\\d)(?<episode>S\\d\\dE\\d\\d)")).toEqual(["episode"]));
});

describe("patternError", () => {
  function errorOf(pattern: string): string {
    try {
      new RegExp(pattern);
    } catch (e) {
      return patternError(pattern, e);
    }
    throw new Error(`"${pattern}" compiles`);
  }

  it("names a group name that is used more than once, e.g. after clicking a snippet button twice", () =>
    expect(errorOf("(?<episode>S\\d\\dE\\d\\d)(?<episode>S\\d\\dE\\d\\d)")).toBe(
      'The group name "episode" is used more than once',
    ));
  it("names the duplicate among other groups", () =>
    expect(errorOf("(?<show>.+) (?<n>\\d+) (?<n>\\d+)")).toBe('The group name "n" is used more than once'));
  it("keeps the engine's message for other errors", () =>
    expect(errorOf("[invalid")).toMatch(/^Invalid regular expression/));
  it("keeps the engine's message when a name is repeated but something else is wrong", () =>
    expect(errorOf("(?<y>a)|(?<y>b)[")).toMatch(/^Invalid regular expression/));
});
