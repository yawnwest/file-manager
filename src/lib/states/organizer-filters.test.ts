import { readDir } from "@tauri-apps/plugin-fs";
import { describe, expect, it, vi } from "vitest";
import {
  compileGlob,
  isEmptyAfterDeletion,
  isEntryEmpty,
  isOrphan,
  isOrphanFile,
  matchesFilters,
  normalizeOrphanBase,
} from "./organizer-filters";
import type { FilterConfig } from "./organizer-types";

vi.mock("@tauri-apps/plugin-fs", () => ({ readDir: vi.fn(), stat: vi.fn() }));

function compiled(includes: string[], excludes: string[]) {
  return {
    include: includes.map(compileGlob),
    exclude: excludes.map(compileGlob),
  };
}

function filters(overrides: Partial<FilterConfig> = {}): FilterConfig {
  return {
    includePatterns: [],
    excludePatterns: [],
    excludeFiles: false,
    excludeFolders: false,
    excludeSystemFiles: false,
    isEmpty: false,
    ...overrides,
  };
}

function matches(pattern: string, path: string): boolean {
  const r = compileGlob(pattern);
  return r !== null && r.test(path);
}

describe("compileGlob", () => {
  describe("no slash → filename match anywhere", () => {
    it("matches exact name at root", () => expect(matches(".husky", ".husky")).toBe(true));
    it("matches exact name in subdir", () => expect(matches(".husky", "a/.husky")).toBe(true));
    it("matches exact name deeply nested", () => expect(matches(".husky", "a/b/c/.husky")).toBe(true));
    it("does not match partial name", () => expect(matches(".husky", "not-.husky")).toBe(false));
    it("does not match child paths", () => expect(matches(".husky", ".husky/child")).toBe(false));

    it("wildcard *.tmp matches at root", () => expect(matches("*.tmp", "file.tmp")).toBe(true));
    it("wildcard *.tmp matches in subdir", () => expect(matches("*.tmp", "src/file.tmp")).toBe(true));
    it("wildcard *.tmp matches in deeply nested subdir", () => expect(matches("*.tmp", "src/sub/file.tmp")).toBe(true));
    it("wildcard *.tmp does not match wrong ext", () => expect(matches("*.tmp", "file.txt")).toBe(false));

    it("node_modules matches anywhere", () => expect(matches("node_modules", "a/b/node_modules")).toBe(true));
  });

  describe("leading slash → anchored to root", () => {
    it("matches at root", () => expect(matches("/src", "src")).toBe(true));
    it("does not match in subdir", () => expect(matches("/src", "a/src")).toBe(false));
    it("matches root with wildcard", () => expect(matches("/src/*.ts", "src/foo.ts")).toBe(true));
    it("does not match nested with anchored wildcard", () =>
      expect(matches("/src/*.ts", "src/sub/foo.ts")).toBe(false));
  });

  describe("slash in middle → full path match", () => {
    it("exact path", () => expect(matches("src/foo.ts", "src/foo.ts")).toBe(true));
    it("no match on different path", () => expect(matches("src/foo.ts", "lib/foo.ts")).toBe(false));
    it("no match on root-only", () => expect(matches("src/foo.ts", "foo.ts")).toBe(false));
  });

  describe("**/ prefix → match anywhere", () => {
    it("**/.husky matches at root", () => expect(matches("**/.husky", ".husky")).toBe(true));
    it("**/.husky matches in subdir", () => expect(matches("**/.husky", "a/.husky")).toBe(true));
    it("**/.husky matches deeply nested", () => expect(matches("**/.husky", "a/b/.husky")).toBe(true));
    it("**/.husky does not match child", () => expect(matches("**/.husky", ".husky/child")).toBe(false));
    it("**/node_modules matches at root", () => expect(matches("**/node_modules", "node_modules")).toBe(true));
    it("**/node_modules matches nested", () => expect(matches("**/node_modules", "a/b/node_modules")).toBe(true));
  });

  describe("/** suffix → match directory and contents", () => {
    it("src/** matches direct child", () => expect(matches("src/**", "src/foo.ts")).toBe(true));
    it("src/** matches nested child", () => expect(matches("src/**", "src/a/b/foo.ts")).toBe(true));
    it("src/** matches the dir itself", () => expect(matches("src/**", "src")).toBe(true));
    it("src/** does not match sibling", () => expect(matches("src/**", "lib/foo.ts")).toBe(false));
  });

  describe("combined ** patterns", () => {
    it("**/.husky/** matches dir itself", () => expect(matches("**/.husky/**", ".husky")).toBe(true));
    it("**/.husky/** matches dir in subdir", () => expect(matches("**/.husky/**", "a/.husky")).toBe(true));
    it("**/.husky/** matches child", () => expect(matches("**/.husky/**", ".husky/child")).toBe(true));
    it("**/.husky/** matches nested child", () => expect(matches("**/.husky/**", "a/.husky/b/c")).toBe(true));
    it("**/*.ts matches ts files anywhere", () => expect(matches("**/*.ts", "src/foo.ts")).toBe(true));
    it("**/*.ts matches at root", () => expect(matches("**/*.ts", "foo.ts")).toBe(true));
  });

  describe("special characters", () => {
    it("? matches exactly one character", () => {
      expect(compileGlob("a?c")!.test("abc")).toBe(true);
      expect(compileGlob("a?c")!.test("ac")).toBe(false);
      expect(compileGlob("a?c")!.test("a/c")).toBe(false);
    });

    it("treats regex characters in names literally", () => {
      for (const name of ["file (1).txt", "[draft].md", "a+b", "{x}", "$HOME", "a|b", "^x"]) {
        expect(compileGlob(name)!.test(name), name).toBe(true);
      }
      expect(compileGlob("file (1).txt")!.test("file 1.txt")).toBe(false);
      expect(compileGlob("a.b")!.test("axb")).toBe(false);
    });

    it("**/ in the middle matches zero or more folders", () => {
      expect(compileGlob("a/**/b")!.test("a/b")).toBe(true);
      expect(compileGlob("a/**/b")!.test("a/x/y/b")).toBe(true);
      expect(compileGlob("a/**/b")!.test("a/xb")).toBe(false);
    });
  });

  describe("speed", () => {
    it("stays fast for globs with many wildcards (no catastrophic backtracking)", () => {
      const name = "a".repeat(60);
      for (const glob of ["*a*a*a*a*a*a*b", "**/*a*a*a*a*a*a*b", "*a*a*a*a*a*a*b/**"]) {
        const started = performance.now();
        expect(compileGlob(glob)!.test(name)).toBe(false);
        expect(performance.now() - started, glob).toBeLessThan(50);
      }
    });
  });

  describe("trailing slash stripped", () => {
    it(".husky/ same as .husky", () => expect(matches(".husky/", ".husky")).toBe(true));
    it("src/ same as src", () => expect(matches("src/", "a/src")).toBe(true));
  });

  describe("case sensitive", () => {
    it("does not match different case", () => expect(matches(".HUSKY", "a/.husky")).toBe(false));
    it("matches same case", () => expect(matches(".husky", "a/.husky")).toBe(true));
    it("wildcard *.TS does not match foo.ts", () => expect(matches("*.TS", "foo.ts")).toBe(false));
    it("wildcard *.ts matches foo.ts", () => expect(matches("*.ts", "foo.ts")).toBe(true));
    it("NODE_MODULES does not match node_modules", () => expect(matches("NODE_MODULES", "node_modules")).toBe(false));
  });
});

describe("isOrphan", () => {
  it("returns true when no partner extension present", () =>
    expect(isOrphan(new Set(["raf"]), ["jpg", "heic"])).toBe(true));

  it("returns false when one partner extension present", () =>
    expect(isOrphan(new Set(["raf", "jpg"]), ["jpg", "heic"])).toBe(false));

  it("returns false when multiple partners present", () =>
    expect(isOrphan(new Set(["xmp", "heic", "jpg"]), ["jpg", "heic"])).toBe(false));

  it("returns true when sibling set is empty", () => expect(isOrphan(new Set(), ["jpg"])).toBe(true));

  it("returns false when partner list is empty (nothing is an orphan yet)", () =>
    expect(isOrphan(new Set(["raf"]), [])).toBe(false));

  it("first partner match is sufficient (no false negative)", () =>
    expect(isOrphan(new Set(["raf", "mov"]), ["jpg", "mov"])).toBe(false));

  it("is case-sensitive — expects pre-normalized lowercase extensions", () => {
    expect(isOrphan(new Set(["jpg"]), ["JPG"])).toBe(true);
    expect(isOrphan(new Set(["jpg"]), ["jpg"])).toBe(false);
  });

  it("file's own extension alone does not rescue it from being an orphan", () =>
    expect(isOrphan(new Set(["raf"]), ["jpg", "heic", "hif", "mov"])).toBe(true));
});

describe("normalizeOrphanBase", () => {
  it("replaces _o with _: img_o1234 → img_1234", () => expect(normalizeOrphanBase("img_o1234")).toBe("img_1234"));
  it("no _o present → unchanged", () => expect(normalizeOrphanBase("img_1234")).toBe("img_1234"));
  it("_o at end → unchanged", () => expect(normalizeOrphanBase("img_1234_o")).toBe("img_1234_o"));
  it("only the first _o before a digit is replaced", () =>
    expect(normalizeOrphanBase("img_o1234_o5")).toBe("img_1234_o5"));
  it("uppercase _O is not replaced — expects pre-lowercased input", () =>
    expect(normalizeOrphanBase("IMG_O1234")).toBe("IMG_O1234"));
  it("_o starting a word is not replaced", () => {
    expect(normalizeOrphanBase("yellow_oak")).toBe("yellow_oak");
    expect(normalizeOrphanBase("photo_of_cat")).toBe("photo_of_cat");
  });
  it("finds the camera prefix after a word that starts with _o", () =>
    expect(normalizeOrphanBase("trip_old_o0042")).toBe("trip_old_0042"));
});

describe("isOrphanFile", () => {
  const check = isOrphanFile;

  it("is never an orphan without partner extensions, even when no sibling base exists", () =>
    expect(check("img_o1234", "aae", new Map([["img_o1234", new Set(["aae"])]]), [])).toBe(false));

  it("photo_of_cat.raf is NOT orphan when photo_of_cat.jpg exists", () => {
    const map = new Map([["photo_of_cat", new Set(["raf", "jpg"])]]);
    expect(check("photo_of_cat", "raf", map, ["jpg"])).toBe(false);
  });

  it("IMG_O1234.AAE is NOT orphan when IMG_1234.JPG exists", () => {
    const map = new Map([
      ["img_o1234", new Set(["aae"])],
      ["img_1234", new Set(["jpg"])],
    ]);
    expect(check("img_o1234", "aae", map, ["jpg", "heic"])).toBe(false);
  });

  it("IMG_O1234.AAE IS orphan when no non-_O JPG exists", () => {
    const map = new Map([["img_o1234", new Set(["aae"])]]);
    expect(check("img_o1234", "aae", map, ["jpg", "heic"])).toBe(true);
  });

  it("IMG_O1234.AAE IS orphan when only IMG_O1234.JPG exists (same _O partner does not count)", () => {
    const map = new Map([["img_o1234", new Set(["aae", "jpg"])]]);
    expect(check("img_o1234", "aae", map, ["jpg", "heic"])).toBe(true);
  });

  it("IMG_1234.RAF without _o: has JPG partner → not orphan", () => {
    const map = new Map([["img_1234", new Set(["raf", "jpg"])]]);
    expect(check("img_1234", "raf", map, ["jpg", "heic"])).toBe(false);
  });

  it("only maps _O for AAE sidecars: scan_o1.tif is NOT orphan when scan_o1.jpg exists", () => {
    const map = new Map([["scan_o1", new Set(["tif", "jpg"])]]);
    expect(check("scan_o1", "tif", map, ["jpg"])).toBe(false);
  });

  it("scan_o1.tif IS orphan when only scan_1.jpg exists", () => {
    const map = new Map([
      ["scan_o1", new Set(["tif"])],
      ["scan_1", new Set(["jpg"])],
    ]);
    expect(check("scan_o1", "tif", map, ["jpg"])).toBe(true);
  });

  it("IMG_1234.RAF without _o: no JPG partner → orphan", () => {
    const map = new Map([["img_1234", new Set(["raf"])]]);
    expect(check("img_1234", "raf", map, ["jpg", "heic"])).toBe(true);
  });
});

describe("matchesFilters", () => {
  describe("no patterns → everything passes", () => {
    it("file passes", () => expect(matchesFilters("foo.ts", true, filters(), compiled([], []))).toBe(true));
    it("folder passes", () => expect(matchesFilters("src", false, filters(), compiled([], []))).toBe(true));
  });

  describe("include only", () => {
    it("matching file passes", () =>
      expect(matchesFilters("foo.ts", true, filters(), compiled(["*.ts"], []))).toBe(true));
    it("non-matching file fails", () =>
      expect(matchesFilters("foo.js", true, filters(), compiled(["*.ts"], []))).toBe(false));
    it("filename match works in subdir", () =>
      expect(matchesFilters("src/foo.ts", true, filters(), compiled(["*.ts"], []))).toBe(true));
    it("path pattern include", () =>
      expect(matchesFilters("src/foo.ts", true, filters(), compiled(["src/**"], []))).toBe(true));
    it("path pattern excludes other dir", () =>
      expect(matchesFilters("lib/foo.ts", true, filters(), compiled(["src/**"], []))).toBe(false));
  });

  describe("exclude only", () => {
    it("matching file fails", () =>
      expect(matchesFilters("foo.tmp", true, filters(), compiled([], ["*.tmp"]))).toBe(false));
    it("non-matching file passes", () =>
      expect(matchesFilters("foo.ts", true, filters(), compiled([], ["*.tmp"]))).toBe(true));
    it("matching folder fails", () =>
      expect(matchesFilters("node_modules", false, filters(), compiled([], ["node_modules"]))).toBe(false));
    it("nested match fails", () =>
      expect(matchesFilters("a/b/.husky", false, filters(), compiled([], [".husky"]))).toBe(false));
  });

  describe("include and exclude together", () => {
    it("matches include, not exclude → passes", () =>
      expect(matchesFilters("foo.ts", true, filters(), compiled(["*.ts"], ["*.test.ts"]))).toBe(true));
    it("matches both → exclude wins", () =>
      expect(matchesFilters("foo.test.ts", true, filters(), compiled(["*.ts"], ["*.test.ts"]))).toBe(false));
    it("matches neither → fails on include", () =>
      expect(matchesFilters("foo.js", true, filters(), compiled(["*.ts"], ["*.test.ts"]))).toBe(false));
    it("path include + path exclude passes non-excluded subdir", () =>
      expect(matchesFilters("src/foo.ts", true, filters(), compiled(["src/**"], ["src/generated/**"]))).toBe(true));
    it("path include + path exclude, excluded subdir fails", () =>
      expect(matchesFilters("src/generated/foo.ts", true, filters(), compiled(["src/**"], ["src/generated/**"]))).toBe(
        false,
      ));
  });

  describe("excludeFiles flag", () => {
    it("file fails", () =>
      expect(matchesFilters("foo.ts", true, filters({ excludeFiles: true }), compiled([], []))).toBe(false));
    it("folder passes", () =>
      expect(matchesFilters("src", false, filters({ excludeFiles: true }), compiled([], []))).toBe(true));
    it("file fails even if it matches include", () =>
      expect(matchesFilters("foo.ts", true, filters({ excludeFiles: true }), compiled(["*.ts"], []))).toBe(false));
  });

  describe("excludeFolders flag", () => {
    it("folder fails", () =>
      expect(matchesFilters("src", false, filters({ excludeFolders: true }), compiled([], []))).toBe(false));
    it("file passes", () =>
      expect(matchesFilters("foo.ts", true, filters({ excludeFolders: true }), compiled([], []))).toBe(true));
    it("folder passes when only orphanCheck is set (excludeFolders must be set explicitly)", () =>
      expect(
        matchesFilters("src", false, filters({ orphanCheck: { partnerExtensions: ["jpg"] } }), compiled([], [])),
      ).toBe(true));
    it("folder fails when orphanCheck AND excludeFolders are set", () =>
      expect(
        matchesFilters(
          "src",
          false,
          filters({ orphanCheck: { partnerExtensions: ["jpg"] }, excludeFolders: true }),
          compiled([], []),
        ),
      ).toBe(false));
  });

  describe("case sensitive patterns", () => {
    it("include with wrong case does not match", () =>
      expect(matchesFilters("foo.ts", true, filters(), compiled(["*.TS"], []))).toBe(false));
    it("exclude with wrong case does not block", () =>
      expect(matchesFilters("foo.tmp", true, filters(), compiled([], ["*.TMP"]))).toBe(true));
  });

  describe("excludeSystemFiles flag", () => {
    it(".DS_Store fails", () =>
      expect(matchesFilters(".DS_Store", true, filters({ excludeSystemFiles: true }), compiled([], []))).toBe(false));
    it(".DS_Store in subdir fails", () =>
      expect(matchesFilters("a/.DS_Store", true, filters({ excludeSystemFiles: true }), compiled([], []))).toBe(false));
    it("regular file passes", () =>
      expect(matchesFilters("foo.ts", true, filters({ excludeSystemFiles: true }), compiled([], []))).toBe(true));
    it("AppleDouble ._ file fails", () =>
      expect(matchesFilters("a/._clip.mp4", true, filters({ excludeSystemFiles: true }), compiled([], []))).toBe(
        false,
      ));
    it("system file fails even if include matches", () =>
      expect(
        matchesFilters(".DS_Store", true, filters({ excludeSystemFiles: true }), compiled(["*.DS_Store"], [])),
      ).toBe(false));
  });
});

describe("isEmptyAfterDeletion", () => {
  it("is true when every child is deleted too", () =>
    expect(isEmptyAfterDeletion("dir", ["a.txt", "b"], new Set(["dir/a.txt", "dir/b"]))).toBe(true));

  it("ignores system files", () =>
    expect(isEmptyAfterDeletion("dir", ["a.txt", ".DS_Store"], new Set(["dir/a.txt"]))).toBe(true));

  it("ignores AppleDouble ._ files", () =>
    expect(isEmptyAfterDeletion("dir", ["a.txt", "._a.txt"], new Set(["dir/a.txt"]))).toBe(true));

  it("is false when a child stays", () =>
    expect(isEmptyAfterDeletion("dir", ["a.txt", "keep.txt"], new Set(["dir/a.txt"]))).toBe(false));

  it("only counts children of this folder", () =>
    expect(isEmptyAfterDeletion("dir", ["a.txt"], new Set(["other/a.txt", "dir/sub/a.txt"]))).toBe(false));
});

describe("isEntryEmpty", () => {
  const child = (name: string) => ({ name, isFile: true, isDirectory: false, isSymlink: false });

  it("counts a folder with only system files as empty", async () => {
    vi.mocked(readDir).mockResolvedValue([child(".DS_Store"), child("._clip.mp4")]);
    expect(await isEntryEmpty("/dir", false)).toBe(true);
  });

  it("does not count a folder with a regular file as empty", async () => {
    vi.mocked(readDir).mockResolvedValue([child("._clip.mp4"), child("clip.mp4")]);
    expect(await isEntryEmpty("/dir", false)).toBe(false);
  });
});
