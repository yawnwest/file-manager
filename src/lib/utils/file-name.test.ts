import { expect, it } from "vitest";
import { splitExtension } from "./file-name";

it.each([
  ["clip.mp4", "clip", ".mp4"],
  ["my.best clip.MKV", "my.best clip", ".MKV"],
  ["README", "README", ""],
  [".gitignore", ".gitignore", ""],
  ["clip.", "clip", "."],
])("splits %s", (name, stem, extension) => {
  expect(splitExtension(name)).toEqual({ stem, extension });
});
