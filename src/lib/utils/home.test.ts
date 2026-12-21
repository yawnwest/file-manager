import { describe, expect, it } from "vitest";
import { expandHome } from "./home";

describe("expandHome", () => {
  const home = "/Users/me";

  it("resolves ~ alone to the home folder", () => expect(expandHome("~", home)).toBe("/Users/me"));
  it("resolves ~/ and the path after it", () => {
    expect(expandHome("~/", home)).toBe("/Users/me/");
    expect(expandHome("~/Movies/in", home)).toBe("/Users/me/Movies/in");
  });
  it("accepts a backslash after ~ (Windows)", () =>
    expect(expandHome("~\\Videos", "C:\\Users\\me")).toBe("C:\\Users\\me\\Videos"));
  it("does not double the separator when home ends with one", () =>
    expect(expandHome("~/x", "/Users/me/")).toBe("/Users/me/x"));
  it("leaves other paths alone", () => {
    expect(expandHome("/tmp/~/x", home)).toBe("/tmp/~/x");
    expect(expandHome("~other/x", home)).toBe("~other/x"); // another user's home is not looked up
    expect(expandHome("folder~", home)).toBe("folder~");
    expect(expandHome("", home)).toBe("");
  });
  it("leaves ~ as it is while the home folder is unknown", () => expect(expandHome("~/x", null)).toBe("~/x"));
});
