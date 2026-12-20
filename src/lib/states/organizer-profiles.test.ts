import { describe, expect, it } from "vitest";
import {
  fileNameKey,
  parseProfile,
  pickSections,
  PROFILE_VERSION,
  profileFileName,
  profileNameError,
  profileSections,
  relevantSections,
  sameSettings,
  serializeProfile,
  type Profile,
} from "./organizer-profiles";

const FULL: Profile = {
  name: "Video cleanup",
  filters: {
    recursive: true,
    includePatterns: ["*.mp4", "*.mkv"],
    excludePatterns: ["*.part"],
    excludeFiles: false,
    excludeFolders: true,
    excludeSystemFiles: true,
    isEmpty: false,
  },
  action: "rename",
  move: { targetPath: "/Volumes/Archive" },
  rename: { matchPattern: "^(?<title>.+)\\.mp4$", renamePattern: "$<title> [$<length>].mp4" },
};

describe("serializeProfile / parseProfile", () => {
  it("round-trips a profile with every section", () => {
    expect(parseProfile(serializeProfile(FULL))).toEqual(FULL);
  });

  it("writes the format version, the name and orphanCheck as null when off", () => {
    const json = JSON.parse(serializeProfile(FULL));
    expect(json.version).toBe(PROFILE_VERSION);
    expect(json.name).toBe("Video cleanup");
    expect(json.filters.orphanCheck).toBeNull();
  });

  it("leaves out sections the profile does not hold", () => {
    const json = JSON.parse(serializeProfile({ name: "Only rename", rename: FULL.rename }));
    expect(Object.keys(json)).toEqual(["version", "name", "rename"]);
  });

  it("round-trips the orphan check", () => {
    const profile: Profile = {
      name: "Orphans",
      filters: { ...FULL.filters!, orphanCheck: { partnerExtensions: ["jpg", "heic"] } },
    };
    expect(parseProfile(serializeProfile(profile))).toEqual(profile);
  });

  it("does not share arrays with the profile it serialized", () => {
    const profile = structuredClone(FULL);
    const parsed = parseProfile(serializeProfile(profile));
    parsed.filters!.includePatterns.push("*.avi");
    expect(profile.filters!.includePatterns).toEqual(["*.mp4", "*.mkv"]);
  });
});

describe("parseProfile", () => {
  it("fills in defaults for values missing inside a section", () => {
    const profile = parseProfile(JSON.stringify({ version: 1, name: "x", filters: {}, rename: {}, move: {} }));
    expect(profile.filters).toEqual({
      recursive: false,
      includePatterns: [],
      excludePatterns: [],
      excludeFiles: false,
      excludeFolders: false,
      excludeSystemFiles: true,
      isEmpty: false,
    });
    expect(profile.rename).toEqual({ matchPattern: ".*", renamePattern: "$<filename>" });
    expect(profile.move).toEqual({ targetPath: "" });
  });

  it("ignores unknown keys", () => {
    const profile = parseProfile(JSON.stringify({ version: 1, name: "x", extra: 1, filters: { future: true } }));
    expect(profile.name).toBe("x");
    expect(profile.filters).toBeDefined();
  });

  it("treats null sections as left out", () => {
    const profile = parseProfile(JSON.stringify({ version: 1, name: "x", filters: null, action: null }));
    expect(profileSections(profile)).toEqual([]);
  });

  it("turns folders off when the orphan check is on", () => {
    const profile = parseProfile(
      JSON.stringify({
        version: 1,
        name: "x",
        filters: { excludeFolders: false, orphanCheck: { partnerExtensions: ["jpg"] } },
      }),
    );
    expect(profile.filters?.excludeFolders).toBe(true);
  });

  it.each([
    ["not JSON", "{", "Not a valid profile file"],
    ["an array", "[]", "Not a valid profile file"],
    ["no version", JSON.stringify({ name: "x" }), '"version" is missing or invalid'],
    ["a newer version", JSON.stringify({ version: PROFILE_VERSION + 1, name: "x" }), "newer version"],
    ["no name", JSON.stringify({ version: 1 }), '"name" is missing'],
    ["a blank name", JSON.stringify({ version: 1, name: "  " }), '"name" is missing'],
    ["an unknown action", JSON.stringify({ version: 1, name: "x", action: "copy" }), '"action"'],
    ["a section that is no object", JSON.stringify({ version: 1, name: "x", rename: "x" }), '"rename"'],
    ["a boolean of the wrong type", JSON.stringify({ version: 1, name: "x", filters: { isEmpty: 1 } }), "isEmpty"],
    [
      "a pattern list of the wrong type",
      JSON.stringify({ version: 1, name: "x", filters: { includePatterns: [1] } }),
      "includePatterns",
    ],
    ["a text of the wrong type", JSON.stringify({ version: 1, name: "x", move: { targetPath: 1 } }), "move.targetPath"],
  ])("refuses %s", (_, text, message) => {
    expect(() => parseProfile(text)).toThrow(message);
  });
});

describe("pickSections / profileSections", () => {
  it("keeps only the chosen sections", () => {
    const picked = pickSections(FULL, ["filters", "rename"]);
    expect(profileSections(picked)).toEqual(["filters", "rename"]);
    expect(picked.name).toBe("Video cleanup");
  });
});

describe("relevantSections", () => {
  it.each([
    ["delete", ["filters", "action"]],
    ["move", ["filters", "action", "move"]],
    ["rename", ["filters", "action", "rename"]],
  ] as const)("%s → %j", (action, sections) => {
    expect(relevantSections(action)).toEqual(sections);
  });
});

describe("sameSettings", () => {
  it("ignores the name", () => {
    expect(sameSettings(FULL, { ...FULL, name: "Other" })).toBe(true);
  });

  it("sees a changed value", () => {
    expect(sameSettings(FULL, { ...FULL, action: "move" })).toBe(false);
  });

  it("treats an orphan check that is off the same, whether undefined or missing", () => {
    const a: Profile = { name: "a", filters: { ...FULL.filters!, orphanCheck: undefined } };
    const b: Profile = { name: "b", filters: { ...FULL.filters! } };
    expect(sameSettings(a, b)).toBe(true);
  });
});

describe("profileNameError", () => {
  it("accepts a normal name", () => {
    expect(profileNameError("Video cleanup")).toBe("");
  });

  it("refuses a blank or overlong name", () => {
    expect(profileNameError("   ")).not.toBe("");
    expect(profileNameError("x".repeat(101))).not.toBe("");
  });
});

describe("profileFileName", () => {
  it.each([
    ["Video cleanup", "Video cleanup.json"],
    ["  spaced   out  ", "spaced out.json"],
    ['a/b\\c:d*e?f"g<h>i|j', "a_b_c_d_e_f_g_h_i_j.json"],
    [".hidden", "_hidden.json"],
    ["ends with dot.", "ends with dot.json"],
    ["CON", "CON_.json"],
    ["com1", "com1_.json"],
    ["...", "_.json"],
  ])("%j → %j", (name, fileName) => {
    expect(profileFileName(name)).toBe(fileName);
  });
});

describe("fileNameKey", () => {
  it("matches names that differ only in letter case or Unicode form", () => {
    expect(fileNameKey("Videos.json")).toBe(fileNameKey("videos.json"));
    expect(fileNameKey("Mu\u0308ll.json")).toBe(fileNameKey("Müll.json"));
  });
});
